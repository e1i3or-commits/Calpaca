import type { BookingWindow } from "../core/availability/booking-window-schema";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { activeMemberIds } from "./active-members";
import { getDb } from "./client";
import * as schema from "./schema";
import {
  bookingPages,
  eventTypeFolders,
  eventTypeHosts,
  eventTypes,
  schedules,
  teamMembers,
  teams,
  users,
} from "./schema";
import type { ScheduleOverride, BookingQuestion, EventLocation } from "@calpaca/core";

type Db = NodePgDatabase<typeof schema>;

// Dashboard CRUD: everything the host settings surface needs. Scoping rule
// throughout: a user reaches what they own plus what belongs to a team
// they're a member of.

// ---- directory (people picker) ----

export interface DirectoryUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly timezone: string;
}

export async function listUsers(
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<DirectoryUser[]> {
  if (workspaceId) {
    return executor
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        timezone: users.timezone,
      })
      .from(schema.workspaceMembers)
      .innerJoin(users, eq(schema.workspaceMembers.userId, users.id))
      .where(and(
        eq(schema.workspaceMembers.workspaceId, workspaceId),
        eq(schema.workspaceMembers.status, "active"),
      ))
      .orderBy(users.name);
  }
  const rows = await executor
    .select({ id: users.id, name: users.name, email: users.email, timezone: users.timezone })
    .from(users)
    .where(eq(users.status, "active"))
    .orderBy(users.name);
  return rows;
}

// ---- schedules ----

export interface ScheduleRule {
  readonly dow: number; // 0 = Sunday
  readonly start: string; // "09:00"
  readonly end: string;
}

export interface ScheduleRecord {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly timezone: string;
  readonly rules: readonly ScheduleRule[];
  readonly overrides?: readonly ScheduleOverride[];
}

export async function listSchedulesForUser(userId: string, executor: Db = getDb()): Promise<ScheduleRecord[]> {
  return executor.select().from(schedules).where(eq(schedules.userId, userId));
}

/** True when every teammate this schedule newly forwards to is an active member
 * of the workspace. Targets already saved on it are left alone, so a schedule
 * stays editable after a colleague is deactivated. */
async function forwardTargetsAllowed(
  overrides: readonly ScheduleOverride[],
  saved: readonly ScheduleOverride[],
  workspaceId: string | undefined,
  executor: Db,
): Promise<boolean> {
  const targets = (list: readonly ScheduleOverride[]) =>
    list.flatMap((override) => override.forwardToUserId ? [override.forwardToUserId] : []);
  const known = new Set(targets(saved));
  const added = targets(overrides).filter((id) => !known.has(id));
  if (added.length === 0) return true;
  if (!workspaceId) return false;
  const active = await activeMemberIds({ workspaceId }, added, executor);
  return added.every((id) => active.has(id));
}

export async function createSchedule(
  input: {
    userId: string;
    name: string;
    timezone: string;
    rules: ScheduleRule[];
    overrides: ScheduleOverride[];
  },
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<ScheduleRecord | "forward_target_not_active"> {
  if (!(await forwardTargetsAllowed(input.overrides, [], workspaceId, executor))) {
    return "forward_target_not_active";
  }
  const [row] = await executor.insert(schedules).values(input).returning();
  return row!;
}

export async function updateSchedule(
  id: string,
  userId: string,
  patch: Partial<{
    name: string;
    timezone: string;
    rules: ScheduleRule[];
    overrides: ScheduleOverride[];
  }>,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<ScheduleRecord | null | "forward_target_not_active"> {
  if (patch.overrides) {
    const [saved] = await executor
      .select({ overrides: schedules.overrides })
      .from(schedules)
      .where(and(eq(schedules.id, id), eq(schedules.userId, userId)));
    if (!saved) return null;
    if (!(await forwardTargetsAllowed(patch.overrides, saved.overrides, workspaceId, executor))) {
      return "forward_target_not_active";
    }
  }
  const [row] = await executor
    .update(schedules)
    .set(patch)
    .where(and(eq(schedules.id, id), eq(schedules.userId, userId)))
    .returning();
  return row ?? null;
}

/** Returns "in_use" when event types still reference the schedule (FK
 * restricts the delete); the route maps that to a 409. */
export async function deleteSchedule(
  id: string,
  userId: string,
  executor: Db = getDb(),
): Promise<"deleted" | "not_found" | "in_use"> {
  const [ref] = await executor
    .select({ id: eventTypes.id })
    .from(eventTypes)
    .where(eq(eventTypes.scheduleId, id))
    .limit(1);
  if (ref) return "in_use";
  const rows = await executor
    .delete(schedules)
    .where(and(eq(schedules.id, id), eq(schedules.userId, userId)))
    .returning({ id: schedules.id });
  return rows.length > 0 ? "deleted" : "not_found";
}

// ---- teams ----

export interface TeamRecord {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
}

export interface TeamMemberRecord {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly isAdmin: boolean;
}

export async function listTeamsForUser(
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<TeamRecord[]> {
  const [actor] = await executor
    .select({ role: users.appRole, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const [membership] = workspaceId
    ? await executor
        .select({ role: schema.workspaceMembers.role, status: schema.workspaceMembers.status })
        .from(schema.workspaceMembers)
        .where(and(
          eq(schema.workspaceMembers.workspaceId, workspaceId),
          eq(schema.workspaceMembers.userId, userId),
        ))
        .limit(1)
    : [];
  if (
    (workspaceId && membership?.status === "active" &&
      (membership.role === "owner" || membership.role === "admin")) ||
    (!workspaceId &&
    actor?.status === "active"
    && (actor.role === "owner" || actor.role === "admin"))
  ) {
    const query = executor
      .select({ id: teams.id, name: teams.name, slug: teams.slug })
      .from(teams);
    return workspaceId
      ? query.where(eq(teams.workspaceId, workspaceId)).orderBy(teams.name)
      : query.orderBy(teams.name);
  }
  return executor
    .select({ id: teams.id, name: teams.name, slug: teams.slug })
    .from(teams)
    .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
    .where(and(
      eq(teamMembers.userId, userId),
      ...(workspaceId ? [eq(teams.workspaceId, workspaceId)] : []),
    ));
}

export async function isAppAdmin(
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<boolean> {
  if (workspaceId) {
    const [membership] = await executor
      .select({ role: schema.workspaceMembers.role, status: schema.workspaceMembers.status })
      .from(schema.workspaceMembers)
      .where(and(
        eq(schema.workspaceMembers.workspaceId, workspaceId),
        eq(schema.workspaceMembers.userId, userId),
      ));
    return membership?.status === "active"
      && (membership.role === "owner" || membership.role === "admin");
  }
  const [row] = await executor
    .select({ role: users.appRole, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row?.status === "active" && (row.role === "owner" || row.role === "admin");
}

/** Teams are only ever reached from the workspace they belong to. */
export async function isWorkspaceTeam(
  teamId: string,
  workspaceId: string | undefined,
  executor: Db = getDb(),
): Promise<boolean> {
  if (!workspaceId) return false;
  const [row] = await executor
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.workspaceId, workspaceId)));
  return row !== undefined;
}

export async function isTeamMember(teamId: string, userId: string, executor: Db = getDb()): Promise<boolean> {
  const [row] = await executor
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return row !== undefined;
}

export async function isTeamAdmin(teamId: string, userId: string, executor: Db = getDb()): Promise<boolean> {
  const [row] = await executor
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(and(
      eq(teamMembers.teamId, teamId),
      eq(teamMembers.userId, userId),
      eq(teamMembers.isAdmin, true),
    ));
  return row !== undefined;
}

/** Creator becomes the first (admin) member. */
export async function createTeam(
  input: { name: string; slug: string; creatorUserId: string; workspaceId?: string },
  executor: Db = getDb(),
): Promise<TeamRecord | "slug_taken"> {
  return executor.transaction(async (tx) => {
    const [existing] = await tx.select({ id: teams.id }).from(teams).where(and(
      eq(teams.slug, input.slug),
      ...(input.workspaceId ? [eq(teams.workspaceId, input.workspaceId)] : []),
    ));
    if (existing) return "slug_taken";
    const [team] = await tx.insert(teams).values({
      name: input.name,
      slug: input.slug,
      workspaceId: input.workspaceId,
    }).returning();
    await tx.insert(teamMembers).values({ teamId: team!.id, userId: input.creatorUserId, isAdmin: true });
    return { id: team!.id, name: team!.name, slug: team!.slug };
  });
}

export async function listTeamMembers(teamId: string, executor: Db = getDb()): Promise<TeamMemberRecord[]> {
  return executor
    .select({ userId: users.id, name: users.name, email: users.email, isAdmin: teamMembers.isAdmin })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, teamId));
}

export async function addTeamMember(
  teamId: string,
  userId: string,
  workspaceId: string | undefined,
  executor: Db = getDb(),
): Promise<"added" | "not_active_member"> {
  const active = workspaceId
    ? await activeMemberIds({ workspaceId }, [userId], executor)
    : new Set<string>();
  if (!active.has(userId)) return "not_active_member";
  await executor.insert(teamMembers).values({ teamId, userId }).onConflictDoNothing();
  return "added";
}

export async function removeTeamMember(
  teamId: string,
  userId: string,
  executor: Db = getDb(),
): Promise<"removed" | "not_found" | "last_admin"> {
  return executor.transaction(async (tx) => {
    const [target] = await tx
      .select({ isAdmin: teamMembers.isAdmin })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
      .limit(1);
    if (!target) return "not_found";
    if (target.isAdmin) {
      const admins = await tx
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.isAdmin, true)));
      if (admins.length === 1) return "last_admin";
    }
    await tx
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    return "removed";
  });
}

export async function updateTeamMemberAdmin(
  teamId: string,
  userId: string,
  isAdmin: boolean,
  executor: Db = getDb(),
): Promise<"updated" | "not_found" | "last_admin"> {
  return executor.transaction(async (tx) => {
    const [target] = await tx
      .select({ isAdmin: teamMembers.isAdmin })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
      .limit(1);
    if (!target) return "not_found";
    if (target.isAdmin && !isAdmin) {
      const admins = await tx
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.isAdmin, true)));
      if (admins.length === 1) return "last_admin";
    }
    await tx
      .update(teamMembers)
      .set({ isAdmin })
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    return "updated";
  });
}

// ---- event types ----

export interface EventTypeHostInput {
  readonly userId: string;
  readonly role: "member" | "required" | "optional";
  readonly weight: number;
}

export interface AdminEventType {
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly teamId: string | null;
  readonly folderId: string | null;
  /** Set when the link belongs to an Engagement (onboarding kickoff, follow-ups, check-in, a conversation). */
  readonly engagementId?: string | null;
  readonly slug: string;
  readonly title: string;
  readonly description?: string | null;
  readonly durationMinutes: number;
  readonly selectableDurations?: number[];
  readonly capacity?: number;
  readonly bufferBeforeMin: number;
  readonly bufferAfterMin: number;
  readonly minimumNoticeMin: number;
  readonly bookingWindow?: BookingWindow | null;
  readonly rollingWindowDays: number;
  readonly mode: "solo" | "round_robin" | "group";
  readonly scheduleId: string | null;
  /** optional so pre-theming test fixtures stay valid; reads always set it */
  readonly theme?: string;
  readonly layout?: string;
  readonly logoUrl?: string | null;
  readonly meetingFormats?: ("phone" | "google_meet")[];
  readonly bookingQuestions?: BookingQuestion[];
  readonly emailVerificationRequired?: boolean;
  readonly guestsEnabled?: boolean;
  readonly locations?: EventLocation[];
  readonly agentPolicy?: {
    readonly enabled: boolean;
    readonly autoExpireHoldsMin?: number;
  };
  /** `active` is false for a host who is no longer an active member of the
   * workspace: they stay listed so an editor can see them, but are never booked. */
  readonly hosts: readonly (EventTypeHostInput & { name: string; email: string; active?: boolean })[];
}

async function hostsFor(
  executor: Db,
  eventTypeIds: readonly string[],
): Promise<Map<string, AdminEventType["hosts"][number][]>> {
  if (eventTypeIds.length === 0) return new Map();
  const rows = await executor
    .select({
      eventTypeId: eventTypeHosts.eventTypeId,
      userId: eventTypeHosts.userId,
      role: eventTypeHosts.role,
      weight: eventTypeHosts.weight,
      name: users.name,
      email: users.email,
      active: sql<boolean>`coalesce(${schema.workspaceMembers.status} = 'active' and ${users.status} = 'active', false)`,
    })
    .from(eventTypeHosts)
    .innerJoin(users, eq(users.id, eventTypeHosts.userId))
    .innerJoin(eventTypes, eq(eventTypes.id, eventTypeHosts.eventTypeId))
    .leftJoin(schema.workspaceMembers, and(
      eq(schema.workspaceMembers.workspaceId, eventTypes.workspaceId),
      eq(schema.workspaceMembers.userId, eventTypeHosts.userId),
    ))
    .where(inArray(eventTypeHosts.eventTypeId, [...eventTypeIds]));
  const byEventType = new Map<string, AdminEventType["hosts"][number][]>();
  for (const { eventTypeId, ...host } of rows) {
    byEventType.set(eventTypeId, [...(byEventType.get(eventTypeId) ?? []), host]);
  }
  return byEventType;
}

function toAdminEventType(
  row: typeof eventTypes.$inferSelect,
  hosts: AdminEventType["hosts"],
): AdminEventType {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    teamId: row.teamId,
    folderId: row.folderId,
    engagementId: row.engagementId,
    slug: row.slug,
    title: row.title,
    description: row.description,
    durationMinutes: row.durationMinutes,
    selectableDurations: row.selectableDurations,
    capacity: row.capacity,
    bufferBeforeMin: row.bufferBeforeMin,
    bufferAfterMin: row.bufferAfterMin,
    minimumNoticeMin: row.minimumNoticeMin,
    bookingWindow: row.bookingWindow,
    rollingWindowDays: row.rollingWindowDays,
    mode: row.mode,
    scheduleId: row.scheduleId,
    theme: row.theme,
    layout: row.layout,
    logoUrl: row.logoUrl,
    meetingFormats: row.meetingFormats,
    bookingQuestions: row.bookingQuestions,
    emailVerificationRequired: row.emailVerificationRequired,
    guestsEnabled: row.guestsEnabled,
    locations: row.locations,
    agentPolicy: row.agentPolicy,
    hosts,
  };
}

export async function listEventTypesForUser(
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType[]> {
  // A workspace admin orchestrates every booking link in the workspace,
  // including a teammate's personal ones — getEventTypeForAdmin already lets
  // them edit those, so hiding them from the list only made the dashboard
  // disagree with the API. Widening requires a workspace to scope to, so a
  // call without one can never reach across workspaces.
  const admin = workspaceId !== undefined
    && await isAppAdmin(userId, executor, workspaceId);
  const memberTeams = admin
    ? []
    : (await listTeamsForUser(userId, executor, workspaceId)).map((t) => t.id);
  const ownership = admin
    ? undefined
    : memberTeams.length > 0
      ? or(eq(eventTypes.ownerUserId, userId), inArray(eventTypes.teamId, memberTeams))
      : eq(eventTypes.ownerUserId, userId);
  const rows = await executor
    .select()
    .from(eventTypes)
    .where(workspaceId
      ? and(eq(eventTypes.workspaceId, workspaceId), ...(ownership ? [ownership] : []))
      : ownership)
    .orderBy(asc(eventTypes.title));
  const hosts = await hostsFor(executor, rows.map((r) => r.id));
  return rows.map((r) => toAdminEventType(r, hosts.get(r.id) ?? []));
}

export interface EventTypeFolderRecord {
  readonly id: string;
  readonly name: string;
  readonly position: number;
}

export async function listEventTypeFolders(
  workspaceId: string,
  executor: Db = getDb(),
): Promise<EventTypeFolderRecord[]> {
  return executor
    .select({
      id: eventTypeFolders.id,
      name: eventTypeFolders.name,
      position: eventTypeFolders.position,
    })
    .from(eventTypeFolders)
    .where(eq(eventTypeFolders.workspaceId, workspaceId))
    .orderBy(asc(eventTypeFolders.position));
}

export async function createEventTypeFolder(
  workspaceId: string,
  name: string,
  executor: Db = getDb(),
): Promise<EventTypeFolderRecord | "name_taken"> {
  return executor.transaction(async (tx) => {
    const existing = await tx.select({ id: eventTypeFolders.id })
      .from(eventTypeFolders)
      .where(and(
        eq(eventTypeFolders.workspaceId, workspaceId),
        sql`lower(${eventTypeFolders.name}) = lower(${name})`,
      ));
    if (existing.length > 0) return "name_taken";
    const [nextRow] = await tx
      .select({ next: sql<number>`coalesce(max(${eventTypeFolders.position}) + 1, 0)` })
      .from(eventTypeFolders)
      .where(eq(eventTypeFolders.workspaceId, workspaceId));
    const [row] = await tx.insert(eventTypeFolders)
      .values({ workspaceId, name, position: nextRow?.next ?? 0 })
      .returning({
        id: eventTypeFolders.id,
        name: eventTypeFolders.name,
        position: eventTypeFolders.position,
      });
    return row!;
  });
}

export async function updateEventTypeFolder(
  id: string,
  workspaceId: string,
  patch: { name?: string; position?: number },
  executor: Db = getDb(),
): Promise<EventTypeFolderRecord | null | "name_taken"> {
  return executor.transaction(async (tx) => {
    if (patch.name !== undefined) {
      const clash = await tx.select({ id: eventTypeFolders.id })
        .from(eventTypeFolders)
        .where(and(
          eq(eventTypeFolders.workspaceId, workspaceId),
          sql`lower(${eventTypeFolders.name}) = lower(${patch.name})`,
          ne(eventTypeFolders.id, id),
        ));
      if (clash.length > 0) return "name_taken";
    }
    const [row] = await tx.update(eventTypeFolders)
      .set(patch)
      .where(and(eq(eventTypeFolders.id, id), eq(eventTypeFolders.workspaceId, workspaceId)))
      .returning({
        id: eventTypeFolders.id,
        name: eventTypeFolders.name,
        position: eventTypeFolders.position,
      });
    return row ?? null;
  });
}

export async function deleteEventTypeFolder(
  id: string,
  workspaceId: string,
  executor: Db = getDb(),
): Promise<"deleted" | "not_found"> {
  // event_types.folder_id is ON DELETE SET NULL: the event types survive.
  const rows = await executor.delete(eventTypeFolders)
    .where(and(eq(eventTypeFolders.id, id), eq(eventTypeFolders.workspaceId, workspaceId)))
    .returning({ id: eventTypeFolders.id });
  return rows.length > 0 ? "deleted" : "not_found";
}

export async function setEventTypeFolder(
  eventTypeId: string,
  userId: string,
  folderId: string | null,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType | null | "folder_not_found"> {
  const current = await getEventTypeForAdmin(eventTypeId, userId, executor, workspaceId);
  if (!current) return null;
  if (folderId !== null) {
    const [folder] = await executor.select({ id: eventTypeFolders.id })
      .from(eventTypeFolders)
      .where(and(
        eq(eventTypeFolders.id, folderId),
        ...(workspaceId ? [eq(eventTypeFolders.workspaceId, workspaceId)] : []),
      ));
    if (!folder) return "folder_not_found";
  }
  await executor.update(eventTypes)
    .set({ folderId })
    .where(eq(eventTypes.id, eventTypeId));
  return { ...current, folderId };
}

/** Load one event type the user may manage (owner, team admin, or workspace admin). */
export async function getEventTypeForAdmin(
  id: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType | null> {
  const [row] = await executor.select().from(eventTypes).where(
    workspaceId
      ? and(eq(eventTypes.id, id), eq(eventTypes.workspaceId, workspaceId))
      : eq(eventTypes.id, id),
  );
  if (!row) return null;
  const allowed =
    row.ownerUserId === userId
    || await isAppAdmin(userId, executor, row.workspaceId)
    || (row.teamId !== null && (await isTeamAdmin(row.teamId, userId, executor)));
  if (!allowed) return null;
  const hosts = await hostsFor(executor, [row.id]);
  return toAdminEventType(row, hosts.get(row.id) ?? []);
}

/**
 * Load one event type the user may offer times on. Everything
 * getEventTypeForAdmin allows, plus a listed host of the type or a member of
 * the team that owns it. listEventTypesForAdmin shows members their team's
 * types, so a type the dashboard offers in a picker can never be refused
 * here — that mismatch surfaced as "event_type_not_found" on a team type the
 * requester hosted.
 */
export async function getEventTypeForHost(
  id: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType | null> {
  const managed = await getEventTypeForAdmin(id, userId, executor, workspaceId);
  if (managed) return managed;
  const [row] = await executor.select().from(eventTypes).where(
    workspaceId
      ? and(eq(eventTypes.id, id), eq(eventTypes.workspaceId, workspaceId))
      : eq(eventTypes.id, id),
  );
  if (!row) return null;
  const [host] = await executor
    .select({ userId: eventTypeHosts.userId })
    .from(eventTypeHosts)
    .where(and(eq(eventTypeHosts.eventTypeId, row.id), eq(eventTypeHosts.userId, userId)))
    .limit(1);
  const [member] = row.teamId === null
    ? []
    : await executor
        .select({ userId: teamMembers.userId })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, row.teamId), eq(teamMembers.userId, userId)))
        .limit(1);
  if (!host && !member) return null;
  const hosts = await hostsFor(executor, [row.id]);
  return toAdminEventType(row, hosts.get(row.id) ?? []);
}

export interface EventTypeInput {
  readonly slug: string;
  readonly title: string;
  readonly description?: string | null;
  readonly durationMinutes: number;
  readonly selectableDurations?: number[];
  readonly capacity?: number;
  readonly bufferBeforeMin: number;
  readonly bufferAfterMin: number;
  readonly minimumNoticeMin: number;
  readonly bookingWindow?: BookingWindow | null;
  readonly rollingWindowDays: number;
  readonly mode: "solo" | "round_robin" | "group";
  readonly scheduleId: string | null;
  readonly teamId: string | null;
  readonly folderId?: string | null;
  /** undefined keeps the column default (create) or leaves it unchanged (update) */
  readonly theme?: string;
  readonly layout?: string;
  readonly logoUrl?: string | null;
  readonly meetingFormats?: ("phone" | "google_meet")[];
  readonly bookingQuestions?: BookingQuestion[];
  readonly emailVerificationRequired?: boolean;
  readonly guestsEnabled?: boolean;
  readonly locations?: EventLocation[];
  /** Same compatibility behavior as theme for dashboard clients predating agent policy. */
  readonly agentPolicy?: {
    readonly enabled: boolean;
    readonly autoExpireHoldsMin?: number;
  };
  readonly hosts: readonly EventTypeHostInput[];
}

export async function createEventType(
  ownerUserId: string,
  input: EventTypeInput,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType | "slug_taken" | "host_not_active_member"> {
  return executor.transaction(async (tx) => {
    const resolvedWorkspaceId = workspaceId ?? (
      await tx
        .select({ workspaceId: schema.workspaceMembers.workspaceId })
        .from(schema.workspaceMembers)
        .where(eq(schema.workspaceMembers.userId, ownerUserId))
        .limit(1)
    )[0]?.workspaceId;
    if (!resolvedWorkspaceId) throw new Error("workspace membership required");
    const [existing] = await tx
      .select({ id: eventTypes.id })
      .from(eventTypes)
      .where(and(
        eq(eventTypes.slug, input.slug),
        eq(eventTypes.workspaceId, resolvedWorkspaceId),
      ));
    if (existing) return "slug_taken";
    const hostIds = input.hosts.map((host) => host.userId);
    const active = await activeMemberIds({ workspaceId: resolvedWorkspaceId }, hostIds, tx);
    if (hostIds.some((hostId) => !active.has(hostId))) return "host_not_active_member";
    const [row] = await tx
      .insert(eventTypes)
      .values({
        ...input,
        workspaceId: resolvedWorkspaceId,
        ownerUserId,
        scheduleId: input.scheduleId,
        teamId: input.teamId,
        folderId: input.folderId ?? null,
      })
      .returning();
    if (input.hosts.length > 0) {
      await tx.insert(eventTypeHosts).values(input.hosts.map((h) => ({ ...h, eventTypeId: row!.id })));
    }
    const hosts = await hostsFor(tx, [row!.id]);
    return toAdminEventType(row!, hosts.get(row!.id) ?? []);
  });
}

export async function updateEventType(
  id: string,
  userId: string,
  input: EventTypeInput,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<AdminEventType | null | "host_not_active_member"> {
  return executor.transaction(async (tx) => {
    const existing = await getEventTypeForAdmin(id, userId, tx, workspaceId);
    if (!existing) return null;
    // Only people being added are checked: a link that still lists someone
    // since deactivated has to stay editable, and booking skips them anyway.
    const listed = new Set(existing.hosts.map((host) => host.userId));
    const added = input.hosts.map((host) => host.userId).filter((hostId) => !listed.has(hostId));
    const active = await activeMemberIds({ eventTypeId: id }, added, tx);
    if (added.some((hostId) => !active.has(hostId))) return "host_not_active_member";
    const [row] = await tx
      .update(eventTypes)
      .set({
        slug: input.slug,
        title: input.title,
        description: input.description,
        durationMinutes: input.durationMinutes,
        selectableDurations: input.selectableDurations,
        capacity: input.capacity,
        bufferBeforeMin: input.bufferBeforeMin,
        bufferAfterMin: input.bufferAfterMin,
        minimumNoticeMin: input.minimumNoticeMin,
        bookingWindow: input.bookingWindow,
        rollingWindowDays: input.rollingWindowDays,
        mode: input.mode,
        scheduleId: input.scheduleId,
        teamId: input.teamId,
        folderId: input.folderId ?? null,
        theme: input.theme,
        layout: input.layout,
        logoUrl: input.logoUrl,
        meetingFormats: input.meetingFormats,
        bookingQuestions: input.bookingQuestions,
        emailVerificationRequired: input.emailVerificationRequired,
        guestsEnabled: input.guestsEnabled,
        locations: input.locations,
        agentPolicy: input.agentPolicy,
      })
      .where(eq(eventTypes.id, id))
      .returning();
    // replace-all host assignment: the picker sends the full set
    await tx.delete(eventTypeHosts).where(eq(eventTypeHosts.eventTypeId, id));
    if (input.hosts.length > 0) {
      await tx.insert(eventTypeHosts).values(input.hosts.map((h) => ({ ...h, eventTypeId: id })));
    }
    const hosts = await hostsFor(tx, [id]);
    return toAdminEventType(row!, hosts.get(id) ?? []);
  });
}

/** "in_use" when bookings/holds reference it — surfaced as a 409, never a
 * cascade: booking history is immutable. */
export async function deleteEventType(
  id: string,
  userId: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<"deleted" | "not_found" | "in_use"> {
  const existing = await getEventTypeForAdmin(id, userId, executor, workspaceId);
  if (!existing) return "not_found";
  try {
    return await executor.transaction(async (tx) => {
      await tx.delete(eventTypeHosts).where(eq(eventTypeHosts.eventTypeId, id));
      await tx.delete(eventTypes).where(eq(eventTypes.id, id));
      return "deleted" as const;
    });
  } catch {
    // FK violation from bookings/holds referencing the event type
    return "in_use";
  }
}

export interface BookingPageRecord {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly theme: string;
  readonly logoUrl: string | null;
  readonly eventTypeIds: string[];
}

export async function listBookingPages(
  workspaceId: string,
  executor: Db = getDb(),
): Promise<BookingPageRecord[]> {
  return executor
    .select({
      id: bookingPages.id,
      slug: bookingPages.slug,
      title: bookingPages.title,
      description: bookingPages.description,
      theme: bookingPages.theme,
      logoUrl: bookingPages.logoUrl,
      eventTypeIds: bookingPages.eventTypeIds,
    })
    .from(bookingPages)
    .where(eq(bookingPages.workspaceId, workspaceId))
    .orderBy(bookingPages.title);
}

export async function saveBookingPage(
  workspaceId: string,
  input: Omit<BookingPageRecord, "id">,
  id?: string,
  executor: Db = getDb(),
): Promise<BookingPageRecord | "slug_taken" | "invalid_event_types" | null> {
  const selected = input.eventTypeIds.length
    ? await executor
        .select({ id: eventTypes.id })
        .from(eventTypes)
        .where(and(
          eq(eventTypes.workspaceId, workspaceId),
          inArray(eventTypes.id, input.eventTypeIds),
        ))
    : [];
  if (selected.length !== new Set(input.eventTypeIds).size) return "invalid_event_types";
  try {
    const [row] = id
      ? await executor
          .update(bookingPages)
          .set({ ...input, updatedAt: new Date() })
          .where(and(eq(bookingPages.id, id), eq(bookingPages.workspaceId, workspaceId)))
          .returning()
      : await executor
          .insert(bookingPages)
          .values({ ...input, workspaceId })
          .returning();
    if (!row) return null;
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      description: row.description,
      theme: row.theme,
      logoUrl: row.logoUrl,
      eventTypeIds: row.eventTypeIds,
    };
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return "slug_taken";
    throw error;
  }
}

export async function deleteBookingPage(
  workspaceId: string,
  id: string,
  executor: Db = getDb(),
): Promise<boolean> {
  return (await executor
    .delete(bookingPages)
    .where(and(eq(bookingPages.id, id), eq(bookingPages.workspaceId, workspaceId)))
    .returning({ id: bookingPages.id })).length > 0;
}
