import { bookingWindowSchema } from "../../core/availability/booking-window-schema";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { privateThemeOptions, themeNameSchema } from "../private-themes";
import { Temporal } from "@js-temporal/polyfill";
import { requireSession, type AuthEnv } from "../../auth/session";
import {
  bookingLayoutNames,
  publicThemeNames,
  themeLabels,
  themeNames,
} from "../../core/theming/themes";
import {
  addTeamMember,
  createEventType,
  createEventTypeFolder,
  createSchedule,
  createTeam,
  deleteEventType,
  deleteEventTypeFolder,
  deleteBookingPage,
  deleteSchedule,
  getEventTypeForAdmin,
  isTeamMember,
  isWorkspaceTeam,
  isTeamAdmin,
  isAppAdmin,
  listEventTypesForUser,
  listEventTypeFolders,
  listBookingPages,
  listSchedulesForUser,
  listTeamMembers,
  listTeamsForUser,
  listUsers,
  removeTeamMember,
  setEventTypeFolder,
  updateTeamMemberAdmin,
  updateEventType,
  updateEventTypeFolder,
  updateSchedule,
  saveBookingPage,
  type AdminEventType,
  type BookingPageRecord,
  type DirectoryUser,
  type EventTypeFolderRecord,
  type EventTypeInput,
  type ScheduleRecord,
  type ScheduleRule,
  type TeamMemberRecord,
  type TeamRecord,
} from "../../db/admin-repo";
import {
  isIanaZone,
  type ScheduleOverride,
  type AssignmentExplanation,
  type BookingState,
  type Result,
} from "@calpaca/core";
import {
  getBookingDetailForUser,
  getAssignmentExplanationForUser,
  listBookingsForUser,
  markBookingNoShowForUser,
  getOrganizerBookingAccess,
  type AdminBookingDetail,
  type AdminBookingPage,
  type OrganizerBookingAccess,
} from "../../db/booking-repo";
import {
  cancelAuthorizedBooking,
  defaultBookingDeps,
  parseRescheduleSlot,
  rescheduleAuthorizedBooking,
  type BookingDeps,
} from "./bookings";
import type { AppBookingStateError as BookingStateError } from "../../core/engagement/kickoff-booking";
import { emitBookingWebhook as jobsEmitBookingWebhook } from "../../jobs/index";

/** The dashboard settings surface: event types, schedules, teams, and the
 * user directory behind the people picker. Same injected-deps convention as
 * the other route modules. */
export interface AdminDeps {
  readonly requireAuth: MiddlewareHandler<AuthEnv>;
  readonly listUsers: (workspaceId?: string) => Promise<DirectoryUser[]>;
  readonly listSchedulesForUser: (userId: string) => Promise<ScheduleRecord[]>;
  readonly createSchedule: (input: {
    userId: string;
    name: string;
    timezone: string;
    rules: ScheduleRule[];
    overrides: ScheduleOverride[];
  }, workspaceId?: string) => Promise<ScheduleRecord | "forward_target_not_active">;
  readonly updateSchedule: (
    id: string,
    userId: string,
    patch: Partial<{
      name: string;
      timezone: string;
      rules: ScheduleRule[];
      overrides: ScheduleOverride[];
    }>,
    workspaceId?: string,
  ) => Promise<ScheduleRecord | null | "forward_target_not_active">;
  readonly deleteSchedule: (id: string, userId: string) => Promise<"deleted" | "not_found" | "in_use">;
  readonly listTeamsForUser: (userId: string, workspaceId?: string) => Promise<TeamRecord[]>;
  readonly createTeam: (input: {
    name: string;
    slug: string;
    creatorUserId: string;
    workspaceId?: string;
  }) => Promise<TeamRecord | "slug_taken">;
  readonly isWorkspaceTeam: (teamId: string, workspaceId?: string) => Promise<boolean>;
  readonly isTeamMember: (teamId: string, userId: string) => Promise<boolean>;
  readonly isTeamAdmin: (teamId: string, userId: string) => Promise<boolean>;
  readonly isAppAdmin: (userId: string, workspaceId?: string) => Promise<boolean>;
  readonly listTeamMembers: (teamId: string) => Promise<TeamMemberRecord[]>;
  readonly addTeamMember: (
    teamId: string,
    userId: string,
    workspaceId?: string,
  ) => Promise<"added" | "not_active_member">;
  readonly removeTeamMember: (
    teamId: string,
    userId: string,
  ) => Promise<"removed" | "not_found" | "last_admin">;
  readonly updateTeamMemberAdmin: (
    teamId: string,
    userId: string,
    isAdmin: boolean,
  ) => Promise<"updated" | "not_found" | "last_admin">;
  readonly listEventTypesForUser: (userId: string, workspaceId?: string) => Promise<AdminEventType[]>;
  readonly getEventTypeForAdmin: (id: string, userId: string, workspaceId?: string) => Promise<AdminEventType | null>;
  readonly createEventType: (
    ownerUserId: string,
    input: EventTypeInput,
    workspaceId?: string,
  ) => Promise<AdminEventType | "slug_taken" | "host_not_active_member">;
  readonly updateEventType: (
    id: string,
    userId: string,
    input: EventTypeInput,
    workspaceId?: string,
  ) => Promise<AdminEventType | null | "host_not_active_member">;
  readonly deleteEventType: (id: string, userId: string, workspaceId?: string) => Promise<"deleted" | "not_found" | "in_use">;
  readonly listEventTypeFolders: (workspaceId: string) => Promise<EventTypeFolderRecord[]>;
  readonly createEventTypeFolder: (
    workspaceId: string,
    name: string,
  ) => Promise<EventTypeFolderRecord | "name_taken">;
  readonly updateEventTypeFolder: (
    id: string,
    workspaceId: string,
    patch: { name?: string; position?: number },
  ) => Promise<EventTypeFolderRecord | null | "name_taken">;
  readonly deleteEventTypeFolder: (
    id: string,
    workspaceId: string,
  ) => Promise<"deleted" | "not_found">;
  readonly setEventTypeFolder: (
    eventTypeId: string,
    userId: string,
    folderId: string | null,
    workspaceId?: string,
  ) => Promise<AdminEventType | null | "folder_not_found">;
  readonly listBookingPages?: (workspaceId: string) => Promise<BookingPageRecord[]>;
  readonly saveBookingPage?: (
    workspaceId: string,
    input: Omit<BookingPageRecord, "id">,
    id?: string,
  ) => Promise<BookingPageRecord | "slug_taken" | "invalid_event_types" | null>;
  readonly deleteBookingPage?: (workspaceId: string, id: string) => Promise<boolean>;
  readonly getAssignmentExplanationForUser?: (
    bookingId: string,
    userId: string,
    workspaceId?: string,
  ) => Promise<AssignmentExplanation | null>;
  readonly listBookingsForUser?: (input: {
    userId: string;
    filter: "upcoming" | "past";
    status?: string;
    search?: string;
    page: number;
    pageSize: number;
    now: Temporal.Instant;
    workspaceId?: string;
  }) => Promise<AdminBookingPage>;
  readonly getBookingDetailForUser?: (
    bookingId: string,
    userId: string,
    workspaceId?: string,
  ) => Promise<AdminBookingDetail | null>;
  readonly markBookingNoShowForUser?: (
    bookingId: string,
    userId: string,
    workspaceId?: string,
  ) => Promise<Result<BookingState, BookingStateError> | null>;
  readonly emitBookingWebhook?: (bookingId: string, kind: "no_show") => Promise<void>;
  /** Organizer cancel/reschedule: who may act, and the same booking-change
   * dependencies the invitee token routes use. */
  readonly getOrganizerBookingAccess?: (
    bookingId: string,
    userId: string,
    workspaceId?: string,
  ) => Promise<OrganizerBookingAccess | null>;
  readonly bookingChanges?: BookingDeps;
  readonly now?: () => Temporal.Instant;
}

const defaultDeps: AdminDeps = {
  requireAuth: requireSession,
  listUsers: (workspaceId) => listUsers(undefined, workspaceId),
  listSchedulesForUser: (userId) => listSchedulesForUser(userId),
  createSchedule: (input, workspaceId) => createSchedule(input, undefined, workspaceId),
  updateSchedule: (id, userId, patch, workspaceId) =>
    updateSchedule(id, userId, patch, undefined, workspaceId),
  deleteSchedule: (id, userId) => deleteSchedule(id, userId),
  listTeamsForUser: (userId, workspaceId) =>
    listTeamsForUser(userId, undefined, workspaceId),
  createTeam: (input) => createTeam(input),
  isWorkspaceTeam: (teamId, workspaceId) => isWorkspaceTeam(teamId, workspaceId),
  isTeamMember: (teamId, userId) => isTeamMember(teamId, userId),
  isTeamAdmin: (teamId, userId) => isTeamAdmin(teamId, userId),
  isAppAdmin: (userId, workspaceId) => isAppAdmin(userId, undefined, workspaceId),
  listTeamMembers: (teamId) => listTeamMembers(teamId),
  addTeamMember: (teamId, userId, workspaceId) => addTeamMember(teamId, userId, workspaceId),
  removeTeamMember: (teamId, userId) => removeTeamMember(teamId, userId),
  updateTeamMemberAdmin: (teamId, userId, isAdmin) =>
    updateTeamMemberAdmin(teamId, userId, isAdmin),
  listEventTypesForUser: (userId, workspaceId) =>
    listEventTypesForUser(userId, undefined, workspaceId),
  getEventTypeForAdmin: (id, userId, workspaceId) =>
    getEventTypeForAdmin(id, userId, undefined, workspaceId),
  createEventType: (ownerUserId, input, workspaceId) =>
    createEventType(ownerUserId, input, undefined, workspaceId),
  updateEventType: (id, userId, input, workspaceId) =>
    updateEventType(id, userId, input, undefined, workspaceId),
  deleteEventType: (id, userId, workspaceId) =>
    deleteEventType(id, userId, undefined, workspaceId),
  listEventTypeFolders: (workspaceId) => listEventTypeFolders(workspaceId),
  createEventTypeFolder: (workspaceId, name) => createEventTypeFolder(workspaceId, name),
  updateEventTypeFolder: (id, workspaceId, patch) =>
    updateEventTypeFolder(id, workspaceId, patch),
  deleteEventTypeFolder: (id, workspaceId) => deleteEventTypeFolder(id, workspaceId),
  setEventTypeFolder: (eventTypeId, userId, folderId, workspaceId) =>
    setEventTypeFolder(eventTypeId, userId, folderId, undefined, workspaceId),
  listBookingPages: (workspaceId) => listBookingPages(workspaceId),
  saveBookingPage: (workspaceId, input, id) => saveBookingPage(workspaceId, input, id),
  deleteBookingPage: (workspaceId, id) => deleteBookingPage(workspaceId, id),
  getAssignmentExplanationForUser: (bookingId, userId, workspaceId) =>
    getAssignmentExplanationForUser(bookingId, userId, undefined, workspaceId),
  listBookingsForUser: (input) => listBookingsForUser(input),
  getBookingDetailForUser: (bookingId, userId, workspaceId) =>
    getBookingDetailForUser(bookingId, userId, undefined, workspaceId),
  markBookingNoShowForUser: (bookingId, userId, workspaceId) =>
    markBookingNoShowForUser(bookingId, userId, undefined, workspaceId),
  emitBookingWebhook: (bookingId, kind) => jobsEmitBookingWebhook(bookingId, kind),
  getOrganizerBookingAccess: (bookingId, userId, workspaceId) =>
    getOrganizerBookingAccess(bookingId, userId, undefined, workspaceId),
  bookingChanges: defaultBookingDeps,
  now: () => Temporal.Now.instant(),
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const organizerCancelBodySchema = z.object({
  reason: z.string().trim().max(1000).optional()
    .transform((value) => (value ? value : undefined)),
});

export const organizerRescheduleBodySchema = z.object({
  /** ISO-8601 instant with offset, e.g. 2027-01-04T10:00:00Z. */
  start: z.string().min(1),
  /** Optional; defaults to start plus the booking's current duration, which
   * is the only duration a reschedule accepts. */
  end: z.string().min(1).optional(),
});

const bookingListQuerySchema = z.object({
  filter: z.enum(["upcoming", "past"]).default("upcoming"),
  status: z.enum(["confirmed", "cancelled", "no_show"]).optional(),
  search: z.string().trim().max(160).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  timezone: z.string().refine(isIanaZone, "must be an IANA timezone").default("UTC"),
});

function renderAdminInstant(instant: Temporal.Instant, timezone: string) {
  return {
    utc: instant.toString(),
    invitee: instant.toZonedDateTimeISO(timezone).toString(),
  };
}

function renderAdminBooking(row: AdminBookingPage["bookings"][number], timezone: string) {
  return {
    id: row.id,
    eventType: row.eventType,
    start: renderAdminInstant(row.startsAt, timezone),
    end: renderAdminInstant(row.endsAt, timezone),
    inviteeName: row.inviteeName,
    inviteeEmail: row.inviteeEmail,
    hostUserIds: row.hostUserIds,
    status: row.status,
    inviteStatus: row.inviteStatus,
  };
}

const ruleSchema = z
  .object({
    dow: z.number().int().min(0).max(6),
    start: z.string().regex(HHMM_RE),
    end: z.string().regex(HHMM_RE),
  })
  .refine((r) => r.start < r.end, { message: "start must be before end" });

export const scheduleBodySchema = z.object({
  name: z.string().min(1).max(100),
  timezone: z.string().refine(isIanaZone, "must be an IANA timezone"),
  rules: z.array(ruleSchema).max(50),
  overrides: z.array(z.object({
    startDate: z.string().date(),
    endDate: z.string().date(),
    kind: z.enum(["available", "unavailable"]),
    start: z.string().regex(HHMM_RE).optional(),
    end: z.string().regex(HHMM_RE).optional(),
    forwardToUserId: z.string().uuid().nullable().optional(),
  }).superRefine((value, context) => {
    if (value.endDate < value.startDate) {
      context.addIssue({ code: "custom", message: "end date must not precede start date" });
    }
    if (value.kind === "available" && (!value.start || !value.end)) {
      context.addIssue({ code: "custom", message: "available overrides require start and end times" });
    }
    if ((value.start === undefined) !== (value.end === undefined)) {
      context.addIssue({ code: "custom", message: "start and end times must be provided together" });
    }
    if (value.start && value.end && value.start >= value.end) {
      context.addIssue({ code: "custom", message: "start must be before end" });
    }
    if (value.forwardToUserId && value.kind !== "unavailable") {
      context.addIssue({ code: "custom", message: "only unavailable time can be forwarded" });
    }
  })).max(100).default([]),
});

const folderBodySchema = z.object({ name: z.string().trim().min(1).max(60) });
const folderPatchSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  position: z.number().int().min(0).max(999).optional(),
}).refine((p) => p.name !== undefined || p.position !== undefined, {
  message: "at least one of name or position is required",
});
const eventTypeFolderAssignSchema = z.object({
  folderId: z.string().uuid().nullable(),
});

export const eventTypeBodySchema = z
  .object({
    slug: z.string().min(1).max(80).regex(SLUG_RE, "kebab-case only"),
    title: z.string().min(1).max(200),
    description: z.string().max(2000).nullable().default(null),
    durationMinutes: z.number().int().min(5).max(480),
    selectableDurations: z.array(z.number().int().min(5).max(480)).min(1).max(12).optional(),
    capacity: z.number().int().min(1).max(500).default(1),
    bufferBeforeMin: z.number().int().min(0).max(240),
    bufferAfterMin: z.number().int().min(0).max(240),
    minimumNoticeMin: z.number().int().min(0).max(10080),
    bookingWindow: bookingWindowSchema.nullable().optional(),
    rollingWindowDays: z.number().int().min(1).max(90),
    mode: z.enum(["solo", "round_robin", "group"]),
    scheduleId: z.string().uuid().nullable(),
    teamId: z.string().uuid().nullable(),
    folderId: z.string().uuid().nullable().default(null),
    theme: themeNameSchema.default("default"),
    layout: z.enum(bookingLayoutNames).default("focus"),
    logoUrl: z.string().url().max(2048).nullable().default(null),
    meetingFormats: z.array(z.enum(["phone", "google_meet"])).min(1).max(2)
      .default(["google_meet"]),
    bookingQuestions: z.array(z.object({
      id: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9_-]*$/),
      label: z.string().trim().min(1).max(200),
      type: z.enum(["text", "textarea", "select", "multiselect", "phone", "checkbox"]),
      required: z.boolean(),
      hidden: z.boolean(),
      options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    }).superRefine((question, context) => {
      const needsOptions = question.type === "select" || question.type === "multiselect";
      if (needsOptions && (!question.options || question.options.length < 1)) {
        context.addIssue({ code: "custom", message: "select questions require options" });
      }
    })).max(20).default([]),
    emailVerificationRequired: z.boolean().default(false),
    guestsEnabled: z.boolean().default(false),
    locations: z.array(z.object({
      id: z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9_-]*$/),
      type: z.enum(["google_meet", "phone", "in_person", "custom_url"]),
      label: z.string().trim().min(1).max(200),
      address: z.string().trim().max(500).optional(),
      instructions: z.string().trim().max(2000).optional(),
      url: z.string().url().max(2048).optional(),
      phoneNumber: z.string().trim().max(80).optional(),
      phoneDirection: z.enum(["organizer_calls_invitee", "invitee_calls_organizer"]).optional(),
      hostOverrides: z.record(z.string().uuid(), z.object({
        label: z.string().trim().min(1).max(200).optional(),
        address: z.string().trim().max(500).optional(),
        instructions: z.string().trim().max(2000).optional(),
        url: z.string().url().max(2048).optional(),
        phoneNumber: z.string().trim().max(80).optional(),
        phoneDirection: z.enum(["organizer_calls_invitee", "invitee_calls_organizer"]).optional(),
      })).optional(),
    }).superRefine((location, context) => {
      if (location.type === "in_person" && !location.address) {
        context.addIssue({ code: "custom", message: "in-person locations require an address" });
      }
      if (location.type === "custom_url" && !location.url) {
        context.addIssue({ code: "custom", message: "custom URL locations require a URL" });
      }
      if (
        location.type === "phone"
        && location.phoneDirection === "invitee_calls_organizer"
        && !location.phoneNumber
      ) {
        context.addIssue({ code: "custom", message: "invitee-calls-organizer requires a phone number" });
      }
    })).min(1).max(20).optional(),
    agentPolicy: z
      .object({
        enabled: z.boolean(),
        autoExpireHoldsMin: z.number().int().min(1).max(1440).optional(),
      })
      .optional(),
    hosts: z
      .array(
        z.object({
          userId: z.string().uuid(),
          role: z.enum(["member", "required", "optional"]),
          weight: z.number().int().min(1).max(1000),
        }),
      )
      .min(1, "at least one host")
      .max(50),
  })
  .refine((et) => et.mode !== "solo" || et.hosts.length === 1, {
    message: "solo event types have exactly one host",
  })
  .refine((et) => et.capacity === 1 || et.mode === "solo", {
    message: "capacity event types must use solo mode",
  })
  .refine(
    (et) =>
      !et.selectableDurations
      || (
        new Set(et.selectableDurations).size === et.selectableDurations.length
        && et.selectableDurations.includes(et.durationMinutes)
      ),
    {
      message: "selectable durations must be unique and include the default duration",
      path: ["selectableDurations"],
    },
  )
  .refine((et) => new Set(et.bookingQuestions.map((question) => question.id)).size === et.bookingQuestions.length, {
    message: "booking question ids must be unique",
  })
  .refine((et) => !et.locations || new Set(et.locations.map((location) => location.id)).size === et.locations.length, {
    message: "location ids must be unique",
  });

const teamBodySchema = z.object({
  name: z.string().min(1).max(100),
  slug: z.string().min(1).max(80).regex(SLUG_RE, "kebab-case only"),
});

const memberBodySchema = z.object({ userId: z.string().uuid() });
const memberRoleBodySchema = z.object({ isAdmin: z.boolean() });
const bookingPageBodySchema = z.object({
  slug: z.string().min(1).max(80).regex(SLUG_RE, "kebab-case only"),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).nullable().default(null),
  theme: themeNameSchema.default("default"),
  logoUrl: z.string().url().max(2048).nullable().default(null),
  eventTypeIds: z.array(z.string().uuid()).min(1).max(100)
    .refine((ids) => new Set(ids).size === ids.length, "event types must be unique"),
});

export function createAdminRoutes(deps: AdminDeps = defaultDeps): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  for (const path of [
    "/api/me/users",
    "/api/me/schedules",
    "/api/me/teams",
    "/api/me/event-types",
    "/api/me/event-type-folders",
    "/api/me/booking-pages",
    "/api/me/theme-options",
    "/api/me/bookings",
  ]) {
    router.use(path, deps.requireAuth);
    router.use(`${path}/*`, deps.requireAuth);
  }

  // ---- directory ----

  router.get("/api/me/users", async (c) => {
    return c.json({ users: await deps.listUsers(c.get("user").workspaceId) });
  });

  // ---- booking assignment transparency ----

  router.get("/api/me/bookings/:id/assignment", async (c) => {
    const user = c.get("user");
    const assignment = await deps.getAssignmentExplanationForUser?.(
      c.req.param("id"),
      user.id,
      user.workspaceId,
    );
    if (!assignment) return c.json({ error: "no_assignment" }, 404);
    return c.json({ assignment });
  });

  router.get("/api/me/bookings", async (c) => {
    const parsed = bookingListQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    }
    const { timezone, ...query } = parsed.data;
    const user = c.get("user");
    const page = await deps.listBookingsForUser?.({
      userId: user.id,
      workspaceId: user.workspaceId,
      ...query,
      now: deps.now?.() ?? Temporal.Now.instant(),
    });
    const result = page ?? { bookings: [], total: 0 };
    return c.json({
      bookings: result.bookings.map((booking) => renderAdminBooking(booking, timezone)),
      page: query.page,
      pageSize: query.pageSize,
      total: result.total,
    });
  });

  router.get("/api/me/bookings.csv", async (c) => {
    const parsed = bookingListQuerySchema.omit({ page: true, pageSize: true }).safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    const { timezone, ...filters } = parsed.data;
    const user = c.get("user");
    const now = deps.now?.() ?? Temporal.Now.instant();
    const all: AdminBookingPage["bookings"][number][] = [];
    let page = 1;
    let total = 0;
    do {
      const result = await deps.listBookingsForUser?.({
        userId: user.id,
        workspaceId: user.workspaceId,
        ...filters,
        page,
        pageSize: 100,
        now,
      }) ?? { bookings: [], total: 0 };
      all.push(...result.bookings);
      total = result.total;
      page += 1;
    } while (all.length < total);
    const details = await Promise.all(all.map((booking) =>
      deps.getBookingDetailForUser?.(booking.id, user.id, user.workspaceId)));
    const escapeCsv = (value: unknown) => `"${String(value ?? "").replaceAll("\"", "\"\"")}"`;
    const rows = all.map((booking, index) => {
      const detail = details[index];
      return [
        booking.id,
        booking.eventType.title,
        renderAdminInstant(booking.startsAt, timezone).invitee,
        renderAdminInstant(booking.endsAt, timezone).invitee,
        booking.inviteeName,
        booking.inviteeEmail,
        booking.status,
        booking.inviteStatus,
        detail?.bookingAnswers ? JSON.stringify(detail.bookingAnswers) : "",
        detail?.bookingLocation ? JSON.stringify(detail.bookingLocation) : "",
      ];
    });
    const csv = [
      ["booking_id", "event_type", "start", "end", "invitee_name", "invitee_email", "status", "invite_status", "booking_answers", "location"],
      ...rows,
    ].map((row) => row.map(escapeCsv).join(",")).join("\r\n");
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="calpaca-${filters.filter}-bookings.csv"`);
    return c.body(csv);
  });

  router.get("/api/me/bookings/:id", async (c) => {
    const timezone = c.req.query("timezone") ?? "UTC";
    if (!isIanaZone(timezone)) return c.json({ error: "invalid_timezone" }, 400);
    const user = c.get("user");
    const detail = await deps.getBookingDetailForUser?.(
      c.req.param("id"),
      user.id,
      user.workspaceId,
    );
    if (!detail) return c.json({ error: "booking_not_found" }, 404);
    return c.json({
      ...renderAdminBooking(detail, timezone),
      inviteeTimezone: detail.inviteeTimezone,
      inviteeNotes: detail.inviteeNotes,
      meetingFormat: detail.meetingFormat,
      inviteePhone: detail.inviteePhone,
      routingAnswers: detail.routingAnswers,
      ...(detail.bookingAnswers
        ? { bookingAnswers: detail.bookingAnswers, bookingQuestions: detail.bookingQuestions ?? [] }
        : {}),
      ...(detail.bookingLocation ? { bookingLocation: detail.bookingLocation } : {}),
      hasGoogleEvent: detail.hasGoogleEvent,
      events: detail.events.map((event) => ({
        kind: event.kind,
        payload: event.payload,
        createdAt: event.createdAt.toString(),
      })),
    });
  });

  router.post("/api/me/bookings/:id/no-show", async (c) => {
    const bookingId = c.req.param("id");
    const user = c.get("user");
    const result = await deps.markBookingNoShowForUser?.(
      bookingId,
      user.id,
      user.workspaceId,
    );
    if (!result) return c.json({ error: "booking_not_found" }, 404);
    if (!result.ok) return c.json({ error: result.error.reason }, 409);
    await deps.emitBookingWebhook?.(bookingId, "no_show");
    return c.json({ bookingId, status: result.value.status });
  });

  // ---- organizer cancel / reschedule ----

  /** Resolves who may change the booking: hosts and workspace admins. Someone
   * who can see it but is neither gets 403; anyone else gets the same 404 as
   * the read routes. */
  async function authorizeBookingChange(bookingId: string, user: { id: string; workspaceId?: string }) {
    if (!z.string().uuid().safeParse(bookingId).success) {
      return { ok: false as const, status: 404 as const, body: { error: "booking_not_found" } };
    }
    const access = await deps.getOrganizerBookingAccess?.(bookingId, user.id, user.workspaceId);
    if (!access) return { ok: false as const, status: 404 as const, body: { error: "booking_not_found" } };
    if (access === "viewer") {
      return { ok: false as const, status: 403 as const, body: { error: "not_booking_host" } };
    }
    const booking = await deps.bookingChanges?.getBookingById(bookingId);
    if (!booking || !deps.bookingChanges) {
      return { ok: false as const, status: 404 as const, body: { error: "booking_not_found" } };
    }
    return { ok: true as const, booking, bookingDeps: deps.bookingChanges };
  }

  router.post("/api/me/bookings/:id/cancel", async (c) => {
    const parsed = organizerCancelBodySchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    const authorized = await authorizeBookingChange(c.req.param("id"), user);
    if (!authorized.ok) return c.json(authorized.body, authorized.status);

    const outcome = await cancelAuthorizedBooking(
      authorized.bookingDeps,
      authorized.booking,
      parsed.data.reason,
      { kind: "organizer", userId: user.id },
    );
    if (!outcome.ok) return c.json(outcome.body, outcome.status);
    return c.json({ bookingId: authorized.booking.id, status: outcome.state.status });
  });

  router.post("/api/me/bookings/:id/reschedule", async (c) => {
    const timezone = c.req.query("timezone") ?? "UTC";
    if (!isIanaZone(timezone)) return c.json({ error: "invalid_timezone" }, 400);
    const parsed = organizerRescheduleBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    const authorized = await authorizeBookingChange(c.req.param("id"), user);
    if (!authorized.ok) return c.json(authorized.body, authorized.status);

    const { booking } = authorized;
    let end = parsed.data.end;
    if (end === undefined) {
      try {
        end = Temporal.Instant.from(parsed.data.start)
          .add(booking.startsAt.until(booking.endsAt))
          .toString();
      } catch {
        return c.json({ error: "invalid_window" }, 400);
      }
    }
    const slot = parseRescheduleSlot(parsed.data.start, end);
    if (!slot) return c.json({ error: "invalid_window" }, 400);

    const outcome = await rescheduleAuthorizedBooking(
      authorized.bookingDeps,
      booking,
      slot,
      { kind: "organizer", userId: user.id },
    );
    if (!outcome.ok) return c.json(outcome.body, outcome.status);
    return c.json({
      bookingId: booking.id,
      status: outcome.state.status,
      hostUserIds: outcome.state.hostUserIds,
      start: renderAdminInstant(slot.start, timezone),
      end: renderAdminInstant(slot.end, timezone),
    });
  });

  // ---- schedules ----

  router.get("/api/me/schedules", async (c) => {
    return c.json({ schedules: await deps.listSchedulesForUser(c.get("user").id) });
  });

  router.post("/api/me/schedules", async (c) => {
    const parsed = scheduleBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const { id: userId, workspaceId } = c.get("user");
    if (parsed.data.overrides.some((override) => override.forwardToUserId === userId)) {
      return c.json({ error: "cannot_forward_to_self" }, 409);
    }
    const row = await deps.createSchedule({ userId, ...parsed.data }, workspaceId);
    if (row === "forward_target_not_active") return c.json({ error: row }, 400);
    return c.json(row, 201);
  });

  router.put("/api/me/schedules/:id", async (c) => {
    const parsed = scheduleBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const { id: userId, workspaceId } = c.get("user");
    if (parsed.data.overrides.some((override) => override.forwardToUserId === userId)) {
      return c.json({ error: "cannot_forward_to_self" }, 409);
    }
    const row = await deps.updateSchedule(c.req.param("id"), userId, parsed.data, workspaceId);
    if (row === "forward_target_not_active") return c.json({ error: row }, 400);
    if (!row) return c.json({ error: "schedule_not_found" }, 404);
    return c.json(row);
  });

  router.delete("/api/me/schedules/:id", async (c) => {
    const result = await deps.deleteSchedule(c.req.param("id"), c.get("user").id);
    if (result === "not_found") return c.json({ error: "schedule_not_found" }, 404);
    if (result === "in_use") return c.json({ error: "schedule_in_use" }, 409);
    return c.json({ ok: true });
  });

  // ---- teams ----

  /** A team is open to its own members, or its admins for a change, and to
   * workspace admins, always within the signed-in person's workspace. */
  const mayUseTeam = async (
    teamId: string,
    user: { id: string; workspaceId?: string },
    isAllowed: AdminDeps["isTeamMember"],
  ): Promise<boolean> =>
    await deps.isWorkspaceTeam(teamId, user.workspaceId)
    && (await isAllowed(teamId, user.id) || await deps.isAppAdmin(user.id, user.workspaceId));

  router.get("/api/me/teams", async (c) => {
    const user = c.get("user");
    return c.json({ teams: await deps.listTeamsForUser(user.id, user.workspaceId) });
  });

  router.post("/api/me/teams", async (c) => {
    const parsed = teamBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    const result = await deps.createTeam({
      ...parsed.data,
      creatorUserId: user.id,
      workspaceId: user.workspaceId,
    });
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    return c.json(result, 201);
  });

  router.get("/api/me/teams/:id/members", async (c) => {
    const teamId = c.req.param("id");
    if (!(await mayUseTeam(teamId, c.get("user"), deps.isTeamMember))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    return c.json({ members: await deps.listTeamMembers(teamId) });
  });

  router.post("/api/me/teams/:id/members", async (c) => {
    const teamId = c.req.param("id");
    if (!(await mayUseTeam(teamId, c.get("user"), deps.isTeamAdmin))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    const parsed = memberBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const added = await deps.addTeamMember(teamId, parsed.data.userId, c.get("user").workspaceId);
    if (added === "not_active_member") return c.json({ error: added }, 400);
    return c.json({ ok: true }, 201);
  });

  router.delete("/api/me/teams/:id/members/:userId", async (c) => {
    const teamId = c.req.param("id");
    if (!(await mayUseTeam(teamId, c.get("user"), deps.isTeamAdmin))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    const removed = await deps.removeTeamMember(teamId, c.req.param("userId"));
    if (removed === "not_found") return c.json({ error: "member_not_found" }, 404);
    if (removed === "last_admin") return c.json({ error: "last_team_admin" }, 409);
    return c.json({ ok: true });
  });

  router.patch("/api/me/teams/:id/members/:userId", async (c) => {
    const teamId = c.req.param("id");
    if (!(await mayUseTeam(teamId, c.get("user"), deps.isTeamAdmin))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    const parsed = memberRoleBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const result = await deps.updateTeamMemberAdmin(
      teamId,
      c.req.param("userId"),
      parsed.data.isAdmin,
    );
    if (result === "not_found") return c.json({ error: "member_not_found" }, 404);
    if (result === "last_admin") return c.json({ error: "last_team_admin" }, 409);
    return c.json({ ok: true });
  });

  // ---- event types ----

  const folderIsInWorkspace = async (
    folderId: string | null,
    workspaceId?: string,
  ): Promise<boolean> => {
    if (folderId === null) return true;
    if (!workspaceId) return false;
    const folders = await deps.listEventTypeFolders(workspaceId);
    return folders.some((folder) => folder.id === folderId);
  };

  /**
   * Attaching an event type to a team is allowed for that team's members and
   * for workspace admins: an admin orchestrates the whole workspace's booking
   * links, which is the same rule getEventTypeForAdmin already applies when
   * loading one for edit.
   */
  const mayManageTeam = async (
    teamId: string | null,
    user: { id: string; workspaceId?: string },
  ): Promise<boolean> => {
    if (!teamId) return true;
    return mayUseTeam(teamId, user, deps.isTeamMember);
  };

  router.get("/api/me/theme-options", (c) => {
    return c.json({
      themes: [
        ...themeNames.map((value) => ({ value, label: themeLabels[value] })),
        ...privateThemeOptions(),
      ],
      publicThemes: [...publicThemeNames],
      layouts: [
        { value: "focus", label: "Focus" },
        { value: "split", label: "Split" },
        { value: "compact", label: "Compact" },
      ],
    });
  });

  router.get("/api/me/event-types", async (c) => {
    const user = c.get("user");
    return c.json({
      eventTypes: await deps.listEventTypesForUser(user.id, user.workspaceId),
    });
  });

  router.post("/api/me/event-types", async (c) => {
    const parsed = eventTypeBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    if (!(await mayManageTeam(parsed.data.teamId, user))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    if (!(await folderIsInWorkspace(parsed.data.folderId, user.workspaceId))) {
      return c.json({ error: "folder_not_found" }, 404);
    }
    const result = await deps.createEventType(user.id, parsed.data, user.workspaceId);
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    if (result === "host_not_active_member") return c.json({ error: result }, 400);
    return c.json(result, 201);
  });

  router.put("/api/me/event-types/:id", async (c) => {
    const parsed = eventTypeBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    if (!(await mayManageTeam(parsed.data.teamId, user))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    if (!(await folderIsInWorkspace(parsed.data.folderId, user.workspaceId))) {
      return c.json({ error: "folder_not_found" }, 404);
    }
    const result = await deps.updateEventType(
      c.req.param("id"),
      user.id,
      parsed.data,
      user.workspaceId,
    );
    if (!result) return c.json({ error: "event_type_not_found" }, 404);
    if (result === "host_not_active_member") return c.json({ error: result }, 400);
    return c.json(result);
  });

  router.delete("/api/me/event-types/:id", async (c) => {
    const user = c.get("user");
    const result = await deps.deleteEventType(
      c.req.param("id"),
      user.id,
      user.workspaceId,
    );
    if (result === "not_found") return c.json({ error: "event_type_not_found" }, 404);
    if (result === "in_use") return c.json({ error: "event_type_in_use" }, 409);
    return c.json({ ok: true });
  });

  // ---- event type folders ----

  router.get("/api/me/event-type-folders", async (c) => {
    const workspaceId = c.get("user").workspaceId;
    return c.json({
      folders: workspaceId ? await deps.listEventTypeFolders(workspaceId) : [],
    });
  });

  router.post("/api/me/event-type-folders", async (c) => {
    const parsed = folderBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const workspaceId = c.get("user").workspaceId;
    if (!workspaceId) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.createEventTypeFolder(workspaceId, parsed.data.name);
    if (result === "name_taken") return c.json({ error: "folder_name_taken" }, 409);
    return c.json(result, 201);
  });

  router.put("/api/me/event-type-folders/:id", async (c) => {
    const parsed = folderPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const workspaceId = c.get("user").workspaceId;
    if (!workspaceId) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.updateEventTypeFolder(c.req.param("id"), workspaceId, parsed.data);
    if (result === "name_taken") return c.json({ error: "folder_name_taken" }, 409);
    if (!result) return c.json({ error: "folder_not_found" }, 404);
    return c.json(result);
  });

  router.delete("/api/me/event-type-folders/:id", async (c) => {
    const workspaceId = c.get("user").workspaceId;
    if (!workspaceId) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.deleteEventTypeFolder(c.req.param("id"), workspaceId);
    if (result === "not_found") return c.json({ error: "folder_not_found" }, 404);
    return c.json({ ok: true });
  });

  // Narrow endpoint on purpose: the list row's "Move to" must not have to
  // rebuild a whole event type body from the list projection.
  router.patch("/api/me/event-types/:id/folder", async (c) => {
    const parsed = eventTypeFolderAssignSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    // setEventTypeFolder only scopes the folder-ownership check to a
    // workspace when one is passed — an undefined workspaceId would let a
    // sessionless-workspace caller attach a folder from another workspace.
    const workspaceId = user.workspaceId;
    if (!workspaceId) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.setEventTypeFolder(
      c.req.param("id"),
      user.id,
      parsed.data.folderId,
      workspaceId,
    );
    if (result === "folder_not_found") return c.json({ error: "folder_not_found" }, 404);
    if (!result) return c.json({ error: "event_type_not_found" }, 404);
    return c.json(result);
  });

  router.get("/api/me/booking-pages", async (c) => {
    const workspaceId = c.get("user").workspaceId;
    return c.json({
      bookingPages: workspaceId && deps.listBookingPages
        ? await deps.listBookingPages(workspaceId)
        : [],
    });
  });

  router.post("/api/me/booking-pages", async (c) => {
    const parsed = bookingPageBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    const workspaceId = user.workspaceId;
    if (!workspaceId || !deps.saveBookingPage) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.saveBookingPage(workspaceId, parsed.data);
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    if (result === "invalid_event_types") return c.json({ error: result }, 400);
    return c.json(result, 201);
  });

  router.put("/api/me/booking-pages/:id", async (c) => {
    const parsed = bookingPageBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    const workspaceId = user.workspaceId;
    if (!workspaceId || !deps.saveBookingPage) return c.json({ error: "workspace_not_found" }, 404);
    const result = await deps.saveBookingPage(workspaceId, parsed.data, c.req.param("id"));
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    if (result === "invalid_event_types") return c.json({ error: result }, 400);
    if (!result) return c.json({ error: "booking_page_not_found" }, 404);
    return c.json(result);
  });

  router.delete("/api/me/booking-pages/:id", async (c) => {
    const workspaceId = c.get("user").workspaceId;
    if (!workspaceId || !deps.deleteBookingPage) return c.json({ error: "workspace_not_found" }, 404);
    return (await deps.deleteBookingPage(workspaceId, c.req.param("id")))
      ? c.json({ ok: true })
      : c.json({ error: "booking_page_not_found" }, 404);
  });

  return router;
}

export const adminRoutes = createAdminRoutes();
