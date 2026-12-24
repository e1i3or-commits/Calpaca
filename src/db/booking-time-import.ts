import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Temporal } from "@js-temporal/polyfill";
import type { GoogleEvent } from "@calpaca/core";
import { lockActiveMemberIds } from "./active-members";
import { appendEvent } from "./booking-repo";
import { getDb } from "./client";
import { loadKickoffContext } from "./kickoff-context";
import * as s from "./schema";
import type { CalendarWriteVersion } from "../sync/google";

type Db = NodePgDatabase<typeof s>;
type Observation = typeof s.bookingCalendarObservations.$inferSelect;

/**
 * Records that Calpaca's own write to the organizer's event landed, so the
 * importer knows Google now matches the booking and only later edits are moves.
 */
export async function recordCalendarWrite(
  bookingId: string,
  version: CalendarWriteVersion,
  db: Db = getDb(),
): Promise<void> {
  const reported = new Date(version.updated ?? "");
  const providerUpdatedAt = Number.isFinite(reported.getTime()) ? reported : sql`now()`;
  const row = { providerUpdatedAt, etag: version.etag ?? "", observedAt: sql`now()` };
  await db
    .insert(s.bookingCalendarObservations)
    .values({ bookingId, ...row })
    .onConflictDoUpdate({ target: s.bookingCalendarObservations.bookingId, set: row });
}

function calendarAddress(externalCalendarId: string, ownerEmail: string): string {
  return (externalCalendarId === "primary" ? ownerEmail : externalCalendarId).toLowerCase();
}

function timedRange(event: GoogleEvent): { start: Date; end: Date; updated: Date } | null {
  const start = new Date(event.start?.dateTime ?? "");
  const end = new Date(event.end?.dateTime ?? "");
  const updated = new Date(event.updated ?? "");
  if (![start, end, updated].every((d) => Number.isFinite(d.getTime())) || end <= start) return null;
  return { start, end, updated };
}

/**
 * A move made in Calpaca reaches Google through the invite job. Until that
 * write is recorded, Google still shows the previous time, which must not be
 * read back as a new move. observedAt and createdAt both come from the
 * database clock, so they compare without app/DB skew.
 */
async function calpacaMoveReachedGoogle(tx: Db, bookingId: string, seen: Observation | undefined) {
  const history = await tx
    .select({ kind: s.bookingEvents.kind, payload: s.bookingEvents.payload, createdAt: s.bookingEvents.createdAt })
    .from(s.bookingEvents)
    .where(and(eq(s.bookingEvents.bookingId, bookingId), inArray(s.bookingEvents.kind, ["created", "rescheduled"])))
    .orderBy(desc(s.bookingEvents.createdAt));
  const lastCalpacaMove = history.find(
    (e) => (e.payload as { calendarObserved?: unknown } | null)?.calendarObserved !== true,
  );
  if (!lastCalpacaMove || lastCalpacaMove.kind === "created") return true;
  return !!seen && seen.observedAt >= lastCalpacaMove.createdAt;
}

/**
 * Imports time changes the organizer made in Google to standard bookings (the
 * event Calpaca inserted into their calendar), so reminders and the dashboard
 * follow the meeting. Onboarding bookings are left to
 * reconcileCalendarBookingTimes. An organizer who is not an active member of the
 * booking's workspace cannot move it. Never sends email or writes back to Google.
 */
export async function importBookingTimeChanges(
  connectionId: string,
  events: GoogleEvent[],
  db: Db,
): Promise<void> {
  const [connection] = await db
    .select({ calendar: s.calendarConnections, email: s.users.email })
    .from(s.calendarConnections)
    .innerJoin(s.users, eq(s.users.id, s.calendarConnections.userId))
    .where(eq(s.calendarConnections.id, connectionId));
  if (!connection) return;
  const organizerUserId = connection.calendar.userId;
  const address = calendarAddress(connection.calendar.externalCalendarId, connection.email);

  // Attendee copies of the event share its id; only the organizer's own
  // calendar holds the authoritative time.
  const organized = events.filter(
    (e) => e.status === "confirmed" && e.organizer?.email?.toLowerCase() === address,
  );
  if (organized.length === 0) return;

  const owned = await db
    .select({ id: s.bookings.id, googleEventId: s.bookings.googleEventId, eventTypeId: s.bookings.eventTypeId, workspaceId: s.bookings.workspaceId })
    .from(s.bookings)
    .where(and(
      eq(s.bookings.status, "confirmed"),
      isNotNull(s.bookings.googleEventId),
      sql`${s.bookings.hostUserIds}->>0 = ${organizerUserId}`,
    ));
  const byEventId = new Map(owned.map((b) => [b.googleEventId!, b]));

  for (const event of organized) {
    const booking = byEventId.get(event.id);
    const range = timedRange(event);
    if (!booking || !range) continue;
    if (await loadKickoffContext(booking.eventTypeId, db)) continue;

    await db.transaction(async (tx) => {
      // Before the booking lock, the order confirming a booking uses.
      const active = await lockActiveMemberIds({ workspaceId: booking.workspaceId }, [organizerUserId], tx);
      if (!active.has(organizerUserId)) return;
      const [current] = await tx.select().from(s.bookings).where(eq(s.bookings.id, booking.id)).for("update");
      if (!current || current.status !== "confirmed" || current.googleEventId !== event.id) return;
      const [seen] = await tx
        .select()
        .from(s.bookingCalendarObservations)
        .where(eq(s.bookingCalendarObservations.bookingId, booking.id));
      if (seen && range.updated <= seen.providerUpdatedAt) return;
      if (!(await calpacaMoveReachedGoogle(tx, booking.id, seen))) return;

      const moved = current.startsAt.getTime() !== range.start.getTime()
        || current.endsAt.getTime() !== range.end.getTime();
      if (moved) {
        const recorded = await appendEvent(booking.id, "rescheduled", {
          startsAt: Temporal.Instant.fromEpochMilliseconds(range.start.getTime()),
          endsAt: Temporal.Instant.fromEpochMilliseconds(range.end.getTime()),
          calendarObserved: true,
        }, tx);
        if (!recorded.ok) {
          console.error(`[sync] calendar move for ${booking.id} not imported:`, recorded.error);
          return;
        }
      }
      const row = { providerUpdatedAt: range.updated, etag: event.etag ?? "", observedAt: sql`now()` };
      await tx
        .insert(s.bookingCalendarObservations)
        .values({ bookingId: booking.id, ...row })
        .onConflictDoUpdate({ target: s.bookingCalendarObservations.bookingId, set: row });
    });
  }
}
