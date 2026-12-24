import { authorizeFollowupChange } from "./followup-change-authorization";
import { authorizeInviteeChange } from "./onboarding-contact-state";
import { and, asc, count, desc, eq, gte, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Temporal } from "@js-temporal/polyfill";
import { guardKickoffBooking } from "./kickoff-booking-guard";
import { kickoffHosts, loadKickoffContext, protectedAttendance, protectedOrganizer } from "./kickoff-context";
import { sameRoster } from "../core/engagement/kickoff-booking";
import { queueKickoffDelivery } from "./kickoff-delivery-repo";
import { getDb } from "./client";
import { isAppAdmin } from "./admin-repo";
import { bookingEvents, bookings, eventTypes, teamMembers, users } from "./schema";
import * as schema from "./schema";
import {
  ok,
  err,
  applyEvent,
  projectState,
  type Result,
  type BookingActor,
  type BookingEvent,
  type BookingEventKind,
  type BookingEventPayload,
  type BookingState,
  type BookingRecord,
  type AssignmentExplanation,
  type BookingAnswers,
  type BookingLocation,
} from "@calpaca/core";
import type { AppBookingStateError as BookingStateError } from "../core/engagement/kickoff-booking";

type Db = NodePgDatabase<typeof schema>;

type StoredPayload = Record<string, unknown>;

function toInstant(date: Date): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime());
}

function serializePayload(event: BookingEvent): StoredPayload {
  switch (event.kind) {
    case "created":
      return {
        startsAt: event.payload.startsAt.toString(),
        endsAt: event.payload.endsAt.toString(),
        hostUserIds: event.payload.hostUserIds,
        ...(event.payload.routingAnswers ? { routingAnswers: event.payload.routingAnswers } : {}),
        ...(event.payload.bookingAnswers ? { bookingAnswers: event.payload.bookingAnswers } : {}),
        ...(event.payload.bookingLocation ? { bookingLocation: event.payload.bookingLocation } : {}),
        ...(event.payload.assignment ? { assignment: event.payload.assignment } : {}),
        ...(event.payload.guestEmails?.length ? { guestEmails: event.payload.guestEmails } : {}),
      };
    case "rescheduled":
      return {
        startsAt: event.payload.startsAt.toString(),
        ...(event.payload.calendarObserved ? {calendarObserved:true} : {}),
        endsAt: event.payload.endsAt.toString(),
        ...(event.payload.actor ? { actor: { ...event.payload.actor } } : {}),
      };
    case "cancelled":
      return {
        reason: event.payload.reason,
        ...(event.payload.actor ? { actor: { ...event.payload.actor } } : {}),
      };
    case "reassigned":
      return {
        hostUserIds: event.payload.hostUserIds,
        ...(event.payload.assignment ? { assignment: event.payload.assignment } : {}),
      };
    case "no_show":
    case "invite_sent":
    case "invite_delivered":
    case "reminder_sent":
      return {};
    case "invite_failed":
      return { reason: event.payload.reason };
    case "invitee_changed":
      return { email: event.payload.email, name: event.payload.name, previousEmail: event.payload.previousEmail };
  }
}

function isBookingActor(value: unknown): value is BookingActor {
  if (typeof value !== "object" || value === null) return false;
  const actor = value as Record<string, unknown>;
  return actor["kind"] === "organizer" && typeof actor["userId"] === "string";
}

function deserializeEvent(row: { kind: BookingEventKind; payload: unknown }): BookingEvent {
  const payload = (row.payload ?? {}) as Record<string, unknown>;

  switch (row.kind) {
    case "created": {
      const routingAnswers = payload["routingAnswers"] as
        | Record<string, string | string[]>
        | undefined;
      const assignment = payload["assignment"] as AssignmentExplanation | undefined;
      const bookingAnswers = payload["bookingAnswers"] as BookingAnswers | undefined;
      const bookingLocation = payload["bookingLocation"] as BookingLocation | undefined;
      return {
        kind: "created",
        payload: {
          startsAt: Temporal.Instant.from(payload["startsAt"] as string),
          endsAt: Temporal.Instant.from(payload["endsAt"] as string),
          hostUserIds: payload["hostUserIds"] as string[],
          ...(routingAnswers ? { routingAnswers } : {}),
          ...(bookingAnswers ? { bookingAnswers } : {}),
          ...(bookingLocation ? { bookingLocation } : {}),
          ...(assignment ? { assignment } : {}),
          ...(Array.isArray(payload["guestEmails"]) ? { guestEmails: payload["guestEmails"] as string[] } : {}),
        },
      };
    }
    case "rescheduled":
      return {
        kind: "rescheduled",
        payload: {
          ...(payload["calendarObserved"] === true ? {calendarObserved:true} : {}),
          startsAt: Temporal.Instant.from(payload["startsAt"] as string),
          endsAt: Temporal.Instant.from(payload["endsAt"] as string),
          ...(isBookingActor(payload["actor"]) ? { actor: payload["actor"] } : {}),
        },
      };
    case "cancelled":
      return {
        kind: "cancelled",
        payload: {
          reason: payload["reason"] as string | undefined,
          ...(isBookingActor(payload["actor"]) ? { actor: payload["actor"] } : {}),
        },
      };
    case "reassigned": {
      const assignment = payload["assignment"] as AssignmentExplanation | undefined;
      return {
        kind: "reassigned",
        payload: {
          hostUserIds: payload["hostUserIds"] as string[],
          ...(assignment ? { assignment } : {}),
        },
      };
    }
    case "no_show":
      return { kind: "no_show", payload: {} };
    case "invite_sent":
      return { kind: "invite_sent", payload: {} };
    case "invite_delivered":
      return { kind: "invite_delivered", payload: {} };
    case "invite_failed":
      return { kind: "invite_failed", payload: { reason: payload["reason"] as string | undefined } };
    case "reminder_sent":
      return { kind: "reminder_sent", payload: {} };
    case "invitee_changed":
      return { kind: "invitee_changed", payload: { email: payload["email"] as string, name: payload["name"] as string, previousEmail: payload["previousEmail"] as string } };
  }
}

function currentStateResult(events: readonly BookingEvent[]): Result<BookingState | null, BookingStateError> {
  return events.length === 0 ? ok(null) : projectState(events);
}

async function loadEvents(tx: Db, bookingId: string): Promise<BookingEvent[]> {
  const rows = await tx
    .select({ kind: bookingEvents.kind, payload: bookingEvents.payload })
    .from(bookingEvents)
    .where(eq(bookingEvents.bookingId, bookingId))
    .orderBy(asc(bookingEvents.createdAt));

  return rows.map(deserializeEvent);
}

async function writeProjection(tx: Db, bookingId: string, state: BookingState): Promise<void> {
  await tx
    .update(bookings)
    .set({
      status: state.status,
      inviteStatus: state.inviteStatus,
      startsAt: new Date(state.startsAt.epochMilliseconds),
      endsAt: new Date(state.endsAt.epochMilliseconds),
      hostUserIds: [...state.hostUserIds],
    })
    .where(eq(bookings.id, bookingId));
}

/**
 * Appends one event to a booking's log and folds the new state into the
 * `bookings` projection row, all inside one transaction. The current state
 * is re-derived from the event log (not read off the projection) so a
 * drifted projection can never validate a transition it shouldn't allow;
 * `rebuildProjection` is the repair path for drift itself.
 *
 * The `bookings` row must already exist before the "created" event is
 * appended (booking_events.booking_id is a not-null FK) — callers create it
 * in the same outer transaction, e.g. holds-repo's confirmHold (task 12).
 */
export async function appendEvent<K extends BookingEventKind>(
  bookingId: string,
  kind: K,
  payload: BookingEventPayload<K>,
  executor: Db = getDb(),
  verifiedDeliveryId?: string,
  managedScheduleRequestId?: string,
): Promise<Result<BookingState, BookingStateError>> {
  let event = { kind, payload } as BookingEvent;

  return executor.transaction(async (tx) => {
    const [deliveryBooking]=await tx.select({eventTypeId:bookings.eventTypeId}).from(bookings).where(eq(bookings.id,bookingId));
    const deliveryKickoff=deliveryBooking?await loadKickoffContext(deliveryBooking.eventTypeId,tx):null;
    if(deliveryKickoff) {
      if(deliveryKickoff.meetingKind==="followup" && ["rescheduled","reassigned","cancelled"].includes(kind) && !await authorizeFollowupChange(deliveryKickoff,bookingId,event,managedScheduleRequestId,tx))return err({kind,reason:"followup_managed_schedule"});
      if(kind==="invitee_changed" && !await authorizeInviteeChange(deliveryKickoff,bookingId,event,managedScheduleRequestId,tx))return err({kind,reason:"followup_managed_schedule"});
      for(const hostId of [...kickoffHosts(deliveryKickoff)].sort())await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${hostId}, 0))`);
      await tx.select({id:bookings.id}).from(bookings).where(eq(bookings.id,bookingId)).for("update");
      if(["invite_sent","invite_delivered","invite_failed","reminder_sent"].includes(kind)) {
        const [verified]=verifiedDeliveryId?await tx.select().from(schema.kickoffDeliveries).where(and(eq(schema.kickoffDeliveries.id,verifiedDeliveryId),eq(schema.kickoffDeliveries.bookingId,bookingId))):[];
        if(!verified?.calendarVerifiedAt||!verified.mailAcceptedAt
          ||(kind==="invite_delivered"&&verified.status!=="delivered")
          ||(kind==="invite_failed"&&!verified.recipients.some(person=>person.status==="failed"))) {
          return err({kind,reason:"kickoff_delivery_receipt_required"});
        }
        const [latestTimeSource]=kind==="reminder_sent"?await tx.select({id:bookingEvents.id}).from(bookingEvents).where(and(eq(bookingEvents.bookingId,bookingId),inArray(bookingEvents.kind,["created","rescheduled","invitee_changed"]))).orderBy(desc(bookingEvents.createdAt)).limit(1):[];
        const [latestDeliverySource]=await tx.select({id:schema.kickoffDeliveries.sourceEventId}).from(schema.kickoffDeliveries).where(and(eq(schema.kickoffDeliveries.bookingId,bookingId),inArray(schema.kickoffDeliveries.kind,["created","rescheduled","cancelled"]))).orderBy(desc(schema.kickoffDeliveries.sequence)).limit(1);
        if((kind==="reminder_sent"?latestTimeSource?.id:latestDeliverySource?.id)!==verified.sourceEventId)return err({kind,reason:"kickoff_delivery_superseded"});
      }
    }
    // Only an audited contact change on an issued onboarding follow-up may
    // change who a booking invites.
    if(kind==="invitee_changed" && !deliveryKickoff)return err({kind,reason:"followup_managed_schedule"});
    const events = await loadEvents(tx, bookingId);
    const stateResult = currentStateResult(events);
    if (!stateResult.ok) return stateResult;

    let result = applyEvent(stateResult.value, event);
    if (!result.ok) return result;

    if(kind==="created" || kind==="reassigned" || kind==="rescheduled") {
      const [booking]=await tx.select({eventTypeId:bookings.eventTypeId}).from(bookings).where(eq(bookings.id,bookingId));
      if(booking) {
        const guarded=await guardKickoffBooking(booking.eventTypeId,result.value.hostUserIds,{start:result.value.startsAt,end:result.value.endsAt},tx,bookingId,managedScheduleRequestId);
        if(guarded.kind==="blocked")return err({kind,reason:guarded.error});
        if(guarded.kind==="allowed" && (event.kind==="created" || event.kind==="reassigned")) {
          event={...event,payload:{...event.payload,hostUserIds:guarded.hostUserIds}} as BookingEvent;
          result=applyEvent(stateResult.value,event);
          if(!result.ok)return result;
        }
      }
    }

    const [recorded]=await tx.insert(bookingEvents).values({
      bookingId,
      kind,
      payload: serializePayload(event),
    }).returning({id:bookingEvents.id});
    await writeProjection(tx, bookingId, result.value);
    if(deliveryKickoff && recorded && (kind==="created"||kind==="rescheduled"||kind==="cancelled")) {
      await queueKickoffDelivery(bookingId,recorded.id,kind,tx);
    }
    // Updating the existing calendar event is a reschedule to the provider
    // (same event, new attendee list); the email reads as a new invitation.
    if(deliveryKickoff && recorded && kind==="invitee_changed") {
      await queueKickoffDelivery(bookingId,recorded.id,"rescheduled",tx,"invitee_changed");
    }

    return ok(result.value);
  });
}

/** Repairs a drifted projection by refolding the full event history. */
export async function rebuildProjection(
  bookingId: string,
  executor: Db = getDb(),
): Promise<Result<BookingState, BookingStateError>> {
  return executor.transaction(async (tx) => {
    const events = await loadEvents(tx, bookingId);
    const result = projectState(events);
    if (!result.ok) return result;

    await writeProjection(tx, bookingId, result.value);
    return result;
  });
}

export interface BookingRow {
  readonly id: string;
  readonly workspaceId?: string;
  readonly eventTypeId: string;
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
  readonly inviteeEmail: string;
  readonly inviteeName: string;
  readonly inviteeTimezone: string;
  /** booking-form notes; optional for the same fixture-compatibility reason
   * as inviteStatus below */
  readonly inviteeNotes?: string | null;
  readonly meetingFormat?: string | null;
  readonly inviteePhone?: string | null;
  readonly hostUserIds: readonly string[];
  readonly status: string;
  /** invite lifecycle projection: none | sent | delivered | failed.
   * Optional so BookingRow fixtures that predate the column stay valid;
   * rows loaded from the database always carry it. */
  readonly inviteStatus?: string;
  readonly rescheduleToken: string;
  readonly cancelToken: string;
  readonly routingAnswers?: Record<string, string | string[]> | null;
  readonly bookingAnswers?: BookingAnswers;
  /** Optional so BookingRow fixtures predating the column stay valid; rows
   * loaded from the database always carry it. */
  readonly guestEmails?: readonly string[];
  readonly bookingLocation?: BookingLocation | null;
  /** Google Calendar event id once written through to the organizer host's
   * calendar; null/absent means the ICS email is the calendar artifact.
   * Optional for the same fixture-compatibility reason as inviteStatus. */
  readonly googleEventId?: string | null;
}

/** Loads a booking row for the booking endpoints (task 14): reschedule/cancel
 * authenticate against rescheduleToken/cancelToken here, and /bookings uses it
 * to render the confirmation response after confirmHold. */
export async function getBookingById(
  id: string,
  executor: Db = getDb(),
): Promise<(BookingRow & { readonly workspaceId: string }) | null> {
  const [row] = await executor.select().from(bookings).where(eq(bookings.id, id));
  if (!row) return null;

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    eventTypeId: row.eventTypeId,
    startsAt: Temporal.Instant.fromEpochMilliseconds(row.startsAt.getTime()),
    endsAt: Temporal.Instant.fromEpochMilliseconds(row.endsAt.getTime()),
    inviteeEmail: row.inviteeEmail,
    inviteeName: row.inviteeName,
    inviteeTimezone: row.inviteeTimezone,
    inviteeNotes: row.inviteeNotes,
    meetingFormat: row.meetingFormat,
    inviteePhone: row.inviteePhone,
    hostUserIds: row.hostUserIds,
    status: row.status,
    inviteStatus: row.inviteStatus,
    rescheduleToken: row.rescheduleToken,
    cancelToken: row.cancelToken,
    routingAnswers: row.routingAnswers as Record<string, string | string[]> | null,
    bookingAnswers: row.bookingAnswers,
    guestEmails: row.guestEmails,
    bookingLocation: row.bookingLocation,
    googleEventId: row.googleEventId,
  };
}

/** Records the write-through: set after events.insert succeeds so retries of
 * the invite job see the event already exists. */
export async function setGoogleEventId(
  bookingId: string,
  eventId: string,
  executor: Db = getDb(),
): Promise<void> {
  await executor.update(bookings).set({ googleEventId: eventId }).where(eq(bookings.id, bookingId));
}

export interface InviteHost {
  readonly role?: "required" | "optional";
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly timezone: string;
}

export interface InviteContext {
  readonly meetingKind?: "kickoff" | "followup" | "checkin" | "one_off";
  readonly managementLinksEnabled?: boolean;
  readonly workspaceId: string;
  readonly booking: BookingRow;
  readonly eventTypeTitle: string;
  readonly eventTypeSlug: string;
  readonly eventTypeTheme?: string;
  readonly eventTypeLogoUrl?: string | null;
  readonly bookingQuestions?: readonly import("@calpaca/core").BookingQuestion[];
  readonly hosts: readonly InviteHost[];
  /** Number of reschedules so far — the ICS SEQUENCE for iTIP updates. */
  readonly rescheduleCount: number;
}

/** Everything the invite-email job needs in one load: the booking, the event
 * type's public identity, the hosts' contact details, and the reschedule
 * count that drives the ICS SEQUENCE. */
export async function getInviteContext(
  bookingId: string,
  executor: Db = getDb(),
): Promise<InviteContext | null> {
  const booking = await getBookingById(bookingId, executor);
  if (!booking) return null;

  const [eventType] = await executor
    .select({
      title: eventTypes.title,
      slug: eventTypes.slug,
      theme: eventTypes.theme,
      logoUrl: eventTypes.logoUrl,
      bookingQuestions: eventTypes.bookingQuestions,
    })
    .from(eventTypes)
    .where(eq(eventTypes.id, booking.eventTypeId));
  if (!eventType) return null;

  const kickoff=await loadKickoffContext(booking.eventTypeId,executor);
  const invitationIds=kickoff ? [protectedOrganizer(kickoff),...protectedAttendance(kickoff).map(host=>host.userId).filter(id=>id!==protectedOrganizer(kickoff)).sort()] : [...booking.hostUserIds];
  const hostRows = invitationIds.length
    ? await executor
        .select({ id: users.id, name: users.name, email: users.email, timezone: users.timezone })
        .from(users)
        .where(inArray(users.id, invitationIds))
    : [];
  // preserve hostUserIds order: the first host is the ICS organizer
  const byId = new Map(hostRows.map((h) => [h.id, h]));
  const hosts = invitationIds.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ id: row.id, name: row.name, email: row.email, timezone: row.timezone, ...(kickoff ? {role: protectedAttendance(kickoff).find(host=>host.userId===id)!.role} : {}) }] : [];
  });
  if(kickoff && (!sameRoster(hosts.map(host=>host.id),invitationIds) || !sameRoster(booking.hostUserIds,kickoffHosts(kickoff))
    || hosts[0]?.id!==protectedOrganizer(kickoff))) {
    throw new Error("kickoff_invitation_roster_unavailable");
  }

  const rescheduled = await executor
    .select({ id: bookingEvents.id })
    .from(bookingEvents)
    .where(and(eq(bookingEvents.bookingId, bookingId), eq(bookingEvents.kind, "rescheduled")));

  return {
    workspaceId: booking.workspaceId,
    booking,
    ...(kickoff ? {meetingKind:kickoff.meetingKind,managementLinksEnabled:kickoff.meetingKind!=="followup"} : {}),
    eventTypeTitle: eventType.title,
    eventTypeSlug: eventType.slug,
    eventTypeTheme: eventType.theme,
    eventTypeLogoUrl: eventType.logoUrl,
    bookingQuestions: eventType.bookingQuestions,
    hosts,
    rescheduleCount: rescheduled.length,
  };
}

/**
 * Confirmed bookings due a reminder: starting within `lead` of `now`, where
 * the current time slot was set (created or last rescheduled) before the
 * reminder point — a booking made or moved inside the window just received a
 * confirmation email and gets no extra nudge — and where no reminder has been
 * sent since the last reschedule, so moving a meeting re-arms its reminder.
 * Dedup lives here, in the log, not in a projection flag (see the
 * reminder_sent case in packages/core/src/booking/state.ts).
 */
export async function listBookingsNeedingReminder(
  now: Temporal.Instant,
  lead: Temporal.Duration,
  executor: Db = getDb(),
): Promise<string[]> {
  const nowDate = new Date(now.epochMilliseconds);
  const windowEnd = new Date(now.add(lead).epochMilliseconds);
  const leadMs = lead.total({ unit: "milliseconds" });

  const result = await executor.execute<{ id: string }>(sql`
    select b.id
    from ${bookings} b
    where b.status = 'confirmed'
      and b.starts_at > ${nowDate}
      and b.starts_at <= ${windowEnd}
      and (
        select max(e.created_at) from ${bookingEvents} e
        where e.booking_id = b.id and e.kind in ('created', 'rescheduled')
      ) <= b.starts_at - make_interval(secs => ${leadMs / 1000})
      and not exists (
        select 1 from ${bookingEvents} r
        where r.booking_id = b.id
          and r.kind = 'reminder_sent'
          and r.created_at > coalesce(
            (select max(e2.created_at) from ${bookingEvents} e2
             where e2.booking_id = b.id and e2.kind = 'rescheduled'),
            'epoch'::timestamptz
          )
      )
  `);

  return result.rows.map((row) => row.id);
}

/**
 * Past "created" events for the given hosts, as round-robin's BookingRecord
 * (task 10 input) - `bookedAt` is when the host's turn was used (the booking
 * was created), not the meeting time, since that's what weighted
 * least-recently-booked ranks on. The kind filter narrows the join at the
 * database; the per-host membership test happens in JS because hostUserIds is
 * a jsonb array and this project favors the simple approach over a jsonb
 * containment operator for what is, at this project's scale, a small table.
 */
export async function getBookingHistoryForHosts(
  hostUserIds: readonly string[],
  executor: Db = getDb(),
): Promise<BookingRecord[]> {
  if (hostUserIds.length === 0) return [];
  const wanted = new Set(hostUserIds);

  const rows = await executor
    .select({ hostUserIds: bookings.hostUserIds, createdAt: bookingEvents.createdAt })
    .from(bookingEvents)
    .innerJoin(bookings, eq(bookingEvents.bookingId, bookings.id))
    .where(eq(bookingEvents.kind, "created"));

  const records: BookingRecord[] = [];
  for (const row of rows) {
    for (const hostUserId of row.hostUserIds) {
      if (wanted.has(hostUserId)) {
        records.push({ userId: hostUserId, bookedAt: Temporal.Instant.fromEpochMilliseconds(row.createdAt.getTime()) });
      }
    }
  }
  return records;
}

/**
 * Returns the most recent stored assignment decision visible to an admin.
 * Ownership follows the same owner-or-team-member rule as event-type admin
 * routes. Missing, inaccessible, solo, and group bookings intentionally
 * collapse to null so booking UUIDs cannot be probed across accounts.
 */
export async function getAssignmentExplanationForUser(
  bookingId: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AssignmentExplanation | null> {
  const [row] = await executor
    .select({ payload: bookingEvents.payload })
    .from(bookingEvents)
    .innerJoin(bookings, eq(bookings.id, bookingEvents.bookingId))
    .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, userId)),
    )
    .where(
      and(
        eq(bookings.id, bookingId),
        ...(workspaceId ? [eq(bookings.workspaceId, workspaceId)] : []),
        inArray(bookingEvents.kind, ["created", "reassigned"]),
        or(eq(eventTypes.ownerUserId, userId), eq(teamMembers.userId, userId)),
      ),
    )
    .orderBy(desc(bookingEvents.createdAt), desc(bookingEvents.id))
    .limit(1);

  const payload = (row?.payload ?? {}) as Record<string, unknown>;
  return (payload["assignment"] as AssignmentExplanation | undefined) ?? null;
}

export interface AdminBookingRow {
  readonly id: string;
  readonly eventType: { readonly slug: string; readonly title: string };
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
  readonly inviteeName: string;
  readonly inviteeEmail: string;
  readonly hostUserIds: readonly string[];
  readonly status: string;
  readonly inviteStatus: string;
}

export interface AdminBookingDetail extends AdminBookingRow {
  readonly inviteeTimezone: string;
  readonly inviteeNotes: string | null;
  readonly meetingFormat?: string | null;
  readonly inviteePhone?: string | null;
  readonly routingAnswers: Record<string, string | string[]> | null;
  readonly bookingAnswers?: BookingAnswers;
  readonly bookingQuestions?: readonly import("@calpaca/core").BookingQuestion[];
  readonly bookingLocation?: BookingLocation | null;
  readonly hasGoogleEvent: boolean;
  readonly events: readonly {
    readonly kind: BookingEventKind;
    readonly payload: unknown;
    readonly createdAt: Temporal.Instant;
  }[];
}

export interface AdminBookingPage {
  readonly bookings: readonly AdminBookingRow[];
  readonly total: number;
}

function adminBookingRow(row: {
  id: string;
  slug: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  inviteeName: string;
  inviteeEmail: string;
  hostUserIds: string[];
  status: string;
  inviteStatus: string;
}): AdminBookingRow {
  return {
    id: row.id,
    eventType: { slug: row.slug, title: row.title },
    startsAt: toInstant(row.startsAt),
    endsAt: toInstant(row.endsAt),
    inviteeName: row.inviteeName,
    inviteeEmail: row.inviteeEmail,
    hostUserIds: row.hostUserIds,
    status: row.status,
    inviteStatus: row.inviteStatus,
  };
}

function adminScope(userId: string) {
  return or(
    eq(eventTypes.ownerUserId, userId),
    eq(teamMembers.userId, userId),
    sql`${bookings.hostUserIds} @> ${JSON.stringify([userId])}::jsonb`,
  );
}

/** Every word must match the invitee name, invitee email or event type title. */
function bookingSearchCondition(search: string) {
  return and(...search.split(/\s+/).map((term) => {
    const pattern = `%${term}%`;
    return or(
      ilike(bookings.inviteeName, pattern),
      ilike(bookings.inviteeEmail, pattern),
      ilike(eventTypes.title, pattern),
    )!;
  }))!;
}

export async function listBookingsForUser(
  input: {
    userId: string;
    filter: "upcoming" | "past";
    status?: string;
    search?: string;
    page: number;
    pageSize: number;
    now: Temporal.Instant;
    workspaceId?: string;
  },
  executor: Db = getDb(),
): Promise<AdminBookingPage> {
  const timeCondition =
    input.filter === "upcoming"
      ? gte(bookings.startsAt, new Date(input.now.epochMilliseconds))
      : lt(bookings.startsAt, new Date(input.now.epochMilliseconds));
  const where = and(
    adminScope(input.userId),
    ...(input.workspaceId ? [eq(bookings.workspaceId, input.workspaceId)] : []),
    timeCondition,
    ...(input.status ? [eq(bookings.status, input.status)] : []),
    ...(input.search?.trim() ? [bookingSearchCondition(input.search.trim())] : []),
  );
  const baseSelection = {
    id: bookings.id,
    slug: eventTypes.slug,
    title: eventTypes.title,
    startsAt: bookings.startsAt,
    endsAt: bookings.endsAt,
    inviteeName: bookings.inviteeName,
    inviteeEmail: bookings.inviteeEmail,
    hostUserIds: bookings.hostUserIds,
    status: bookings.status,
    inviteStatus: bookings.inviteStatus,
  };
  const rows = await executor
    .select(baseSelection)
    .from(bookings)
    .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, input.userId)),
    )
    .where(where)
    .orderBy(input.filter === "upcoming" ? asc(bookings.startsAt) : desc(bookings.startsAt))
    .limit(input.pageSize)
    .offset((input.page - 1) * input.pageSize);
  const [totalRow] = await executor
    .select({ total: count() })
    .from(bookings)
    .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, input.userId)),
    )
    .where(where);

  return { bookings: rows.map(adminBookingRow), total: totalRow?.total ?? 0 };
}

export async function getBookingDetailForUser(
  bookingId: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminBookingDetail | null> {
  const [row] = await executor
    .select({
      id: bookings.id,
      slug: eventTypes.slug,
      title: eventTypes.title,
      startsAt: bookings.startsAt,
      endsAt: bookings.endsAt,
      inviteeName: bookings.inviteeName,
      inviteeEmail: bookings.inviteeEmail,
      inviteeTimezone: bookings.inviteeTimezone,
      inviteeNotes: bookings.inviteeNotes,
      meetingFormat: bookings.meetingFormat,
      inviteePhone: bookings.inviteePhone,
      hostUserIds: bookings.hostUserIds,
      status: bookings.status,
      inviteStatus: bookings.inviteStatus,
      routingAnswers: bookings.routingAnswers,
      bookingAnswers: bookings.bookingAnswers,
      bookingQuestions: eventTypes.bookingQuestions,
      bookingLocation: bookings.bookingLocation,
      googleEventId: bookings.googleEventId,
    })
    .from(bookings)
    .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, userId)),
    )
    .where(and(
      eq(bookings.id, bookingId),
      ...(workspaceId ? [eq(bookings.workspaceId, workspaceId)] : []),
      adminScope(userId),
    ));
  if (!row) return null;

  const events = await executor
    .select({
      kind: bookingEvents.kind,
      payload: bookingEvents.payload,
      createdAt: bookingEvents.createdAt,
    })
    .from(bookingEvents)
    .where(eq(bookingEvents.bookingId, bookingId))
    .orderBy(asc(bookingEvents.createdAt), asc(bookingEvents.id));

  return {
    ...adminBookingRow(row),
    inviteeTimezone: row.inviteeTimezone,
    inviteeNotes: row.inviteeNotes,
    meetingFormat: row.meetingFormat,
    inviteePhone: row.inviteePhone,
    routingAnswers: row.routingAnswers as Record<string, string | string[]> | null,
    bookingAnswers: row.bookingAnswers,
    bookingQuestions: row.bookingQuestions,
    bookingLocation: row.bookingLocation,
    hasGoogleEvent: row.googleEventId !== null,
    events: events.map((event) => ({
      kind: event.kind,
      payload: event.payload,
      createdAt: toInstant(event.createdAt),
    })),
  };
}

export async function markBookingNoShowForUser(
  bookingId: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<Result<BookingState, BookingStateError> | null> {
  return executor.transaction(async (tx) => {
    const [visible] = await tx
      .select({ id: bookings.id })
      .from(bookings)
      .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
      .leftJoin(
        teamMembers,
        and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, userId)),
      )
      .where(and(
        eq(bookings.id, bookingId),
        ...(workspaceId ? [eq(bookings.workspaceId, workspaceId)] : []),
        adminScope(userId),
      ));
    if (!visible) return null;
    return appendEvent(bookingId, "no_show", {}, tx);
  });
}

/** How the signed-in organizer relates to a booking for write actions. A
 * "viewer" can see it (event type owner or team member) but is neither one of
 * its hosts nor a workspace admin, so may not cancel or move it. */
export type OrganizerBookingAccess = "host" | "workspace_admin" | "viewer";

/** Null when the booking does not exist in the workspace or the user cannot
 * see it at all, matching the 404 every other /api/me/bookings route returns. */
export async function getOrganizerBookingAccess(
  bookingId: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<OrganizerBookingAccess | null> {
  const [row] = await executor
    .select({ hostUserIds: bookings.hostUserIds })
    .from(bookings)
    .where(and(
      eq(bookings.id, bookingId),
      ...(workspaceId ? [eq(bookings.workspaceId, workspaceId)] : []),
    ));
  if (!row) return null;
  if (row.hostUserIds.includes(userId)) return "host";
  if (await isAppAdmin(userId, executor, workspaceId)) return "workspace_admin";

  const [visible] = await executor
    .select({ id: bookings.id })
    .from(bookings)
    .innerJoin(eventTypes, eq(eventTypes.id, bookings.eventTypeId))
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, eventTypes.teamId), eq(teamMembers.userId, userId)),
    )
    .where(and(eq(bookings.id, bookingId), adminScope(userId)));
  return visible ? "viewer" : null;
}
