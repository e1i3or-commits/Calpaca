import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { and, eq, sql } from "drizzle-orm";
import { Temporal } from "@js-temporal/polyfill";
import { Pool } from "pg";
import {
  createEventType,
  createSchedule,
  updateEventType,
  updateSchedule,
  type EventTypeInput,
} from "../../src/db/admin-repo";
import {
  getBusyForUsers,
  getEventTypeBySlug,
  getEventTypeForBooking,
  getEventTypeHosts,
  getEventTypeProfile,
  getSchedulesForUsers,
} from "../../src/db/availability-repo";
import { attachConversationPlaybook } from "../../src/db/conversation-repo";
import { createEngagement } from "../../src/db/engagement-repo";
import { getBookingById, getInviteContext } from "../../src/db/booking-repo";
import { confirmHold, confirmReschedule, createHold } from "../../src/db/holds-repo";
import * as syncRepo from "../../src/db/sync-repo";
import { createUserInvitation, updateManagedUser } from "../../src/db/user-management-repo";
import * as inviteEmail from "../../src/jobs/invite-email";
import { createAvailabilityRoutes } from "../../src/api/routes/availability";
import {
  createBookingRoutes,
  rescheduleAuthorizedBooking,
  type BookingDeps,
} from "../../src/api/routes/bookings";
import * as schema from "../../src/db/schema";

const NOW = Temporal.Instant.from("2027-05-01T00:00Z");
const slot = {
  start: Temporal.Instant.from("2027-05-03T10:00Z"),
  end: Temporal.Instant.from("2027-05-03T10:30Z"),
};
const ttl = Temporal.Duration.from({ minutes: 10 });
const invitee = { email: "invitee@example.test", name: "Invitee", timezone: "UTC" };
const allDay = [0, 1, 2, 3, 4, 5, 6].map((dow) => ({ dow, start: "08:00", end: "18:00" }));

describe.skipIf(!process.env.TEST_DATABASE_URL)("hosts must be active workspace members", () => {
  async function fixture() {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
    );
    const [home, elsewhere] = await db.insert(schema.workspaces).values([
      { name: "Home", slug: "home", usHolidays: [] },
      { name: "Elsewhere", slug: "elsewhere", usHolidays: [] },
    ]).returning();
    const [owner, mate, former, outsider] = await db.insert(schema.users).values(
      ["owner", "mate", "former", "outsider"].map((name) => ({
        name,
        email: `${name}@example.test`,
      })),
    ).returning();
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: home!.id, userId: owner!.id, role: "owner" },
      { workspaceId: home!.id, userId: mate!.id },
      { workspaceId: home!.id, userId: former!.id, status: "inactive" },
      { workspaceId: elsewhere!.id, userId: outsider!.id, role: "owner" },
    ]);
    await db.insert(schema.schedules).values(
      [owner!, mate!, former!, outsider!].map((user) => ({
        userId: user.id,
        name: "Hours",
        timezone: "UTC",
        rules: allDay,
      })),
    );
    return {
      pool, db, home: home!.id, elsewhere: elsewhere!.id,
      owner: owner!.id, mate: mate!.id, former: former!.id, outsider: outsider!.id,
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const input = (hosts: string[], extra: Partial<EventTypeInput> = {}): EventTypeInput => ({
    slug: "intro",
    title: "Intro",
    durationMinutes: 30,
    bufferBeforeMin: 0,
    bufferAfterMin: 0,
    minimumNoticeMin: 0,
    rollingWindowDays: 30,
    mode: "round_robin",
    scheduleId: null,
    teamId: null,
    hosts: hosts.map((userId) => ({ userId, role: "member" as const, weight: 100 })),
    ...extra,
  });

  /** An event type whose host rows were saved before hosts were checked. */
  async function savedEventType(
    f: Fixture,
    hosts: { userId: string; role?: "member" | "required" | "optional" }[],
    mode: "solo" | "round_robin" | "group" = "round_robin",
  ) {
    const [row] = await f.db.insert(schema.eventTypes).values({
      workspaceId: f.home,
      ownerUserId: f.owner,
      slug: "saved",
      title: "Saved",
      durationMinutes: 30,
      rollingWindowDays: 30,
      minimumNoticeMin: 0,
      mode,
    }).returning();
    if (hosts.length > 0) {
      await f.db.insert(schema.eventTypeHosts).values(
        hosts.map((host) => ({ ...host, eventTypeId: row!.id })),
      );
    }
    return row!.id;
  }

  const deactivate = (f: Fixture, userId: string) =>
    f.db.update(schema.workspaceMembers).set({ status: "inactive" }).where(and(
      eq(schema.workspaceMembers.workspaceId, f.home),
      eq(schema.workspaceMembers.userId, userId),
    ));

  const forwardTo = (userId: string) => [{
    startDate: "2027-05-03",
    endDate: "2027-05-03",
    kind: "unavailable" as const,
    forwardToUserId: userId,
  }];

  const availability = (f: Fixture) => createAvailabilityRoutes({
    getEventTypeBySlug: (slug) => getEventTypeBySlug(slug, f.db, f.home),
    getEventTypeHosts: (id) => getEventTypeHosts(id, f.db),
    getSchedulesForUsers: (ids, eventTypeId) => getSchedulesForUsers(ids, f.db, eventTypeId),
    getBusyForUsers: (ids, window) => getBusyForUsers(ids, window, f.db),
    now: () => NOW,
  });
  const slotsQuery = "/availability?eventTypeSlug=saved&inviteeTimezone=UTC"
    + "&start=2027-05-03T00:00:00Z&end=2027-05-04T00:00:00Z";

  const bookingDeps = (f: Fixture) => ({
    getEventTypeForBooking: (slug: string) => getEventTypeForBooking(slug, f.db, f.home),
    getEventTypeForBookingById: () => getEventTypeForBooking("saved", f.db, f.home),
    getEventTypeHosts: (id: string) => getEventTypeHosts(id, f.db),
    getSchedulesForUsers: (ids: readonly string[], eventTypeId?: string) =>
      getSchedulesForUsers(ids, f.db, eventTypeId),
    getBusyForUsers: (ids: readonly string[], window: Parameters<typeof getBusyForUsers>[1]) =>
      getBusyForUsers(ids, window, f.db),
    createHold: (id: string, hosts: readonly string[], when: typeof slot, length: Temporal.Duration) =>
      createHold(id, hosts, when, length, f.db),
    confirmReschedule: (id: string, holds: readonly string[]) => confirmReschedule(id, holds, f.db),
    now: () => NOW,
  }) as unknown as BookingDeps;
  const requestHold = (f: Fixture) => createBookingRoutes(bookingDeps(f)).request("/holds", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      eventTypeSlug: "saved",
      start: slot.start.toString(),
      end: slot.end.toString(),
    }),
  });
  const heldHosts = async (f: Fixture) =>
    (await f.db.select().from(schema.holds)).map((hold) => hold.hostUserId).sort();

  test("creating an event type accepts active members and refuses anyone else", async () => {
    const f = await fixture();
    try {
      for (const stranger of [f.outsider, f.former]) {
        expect(await createEventType(f.owner, input([f.owner, stranger]), f.db, f.home))
          .toBe("host_not_active_member");
      }
      expect(await f.db.select().from(schema.eventTypes)).toHaveLength(0);

      const created = await createEventType(f.owner, input([f.owner, f.mate]), f.db, f.home);
      if (typeof created === "string") throw new Error(created);
      expect(created.hosts.map((host) => host.userId).sort()).toEqual([f.owner, f.mate].sort());
      expect(created.hosts.every((host) => host.active)).toBe(true);
    } finally {
      await f.pool.end();
    }
  });

  test("updating checks added hosts and keeps a link with a deactivated host editable", async () => {
    const f = await fixture();
    try {
      const created = await createEventType(f.owner, input([f.owner, f.mate]), f.db, f.home);
      if (typeof created === "string") throw new Error(created);
      for (const stranger of [f.outsider, f.former]) {
        expect(await updateEventType(
          created.id, f.owner, input([f.owner, stranger], { title: "Changed" }), f.db, f.home,
        )).toBe("host_not_active_member");
      }
      const [untouched] = await f.db.select().from(schema.eventTypes);
      expect(untouched?.title).toBe("Intro");

      await deactivate(f, f.mate);
      const renamed = await updateEventType(
        created.id, f.owner, input([f.owner, f.mate], { title: "Renamed" }), f.db, f.home,
      );
      if (!renamed || typeof renamed === "string") throw new Error("update refused");
      expect(renamed.title).toBe("Renamed");
      expect(renamed.hosts.find((host) => host.userId === f.mate)?.active).toBe(false);
      expect(renamed.hosts.find((host) => host.userId === f.owner)?.active).toBe(true);
    } finally {
      await f.pool.end();
    }
  });

  test("schedules forward only to active members, and saved targets stay editable", async () => {
    const f = await fixture();
    try {
      const body = { name: "Away", timezone: "UTC", rules: allDay };
      for (const stranger of [f.outsider, f.former]) {
        expect(await createSchedule(
          { userId: f.owner, ...body, overrides: forwardTo(stranger) }, f.db, f.home,
        )).toBe("forward_target_not_active");
      }
      const created = await createSchedule(
        { userId: f.owner, ...body, overrides: forwardTo(f.mate) }, f.db, f.home,
      );
      if (typeof created === "string") throw new Error(created);
      expect(await updateSchedule(
        created.id, f.owner, { overrides: forwardTo(f.outsider) }, f.db, f.home,
      )).toBe("forward_target_not_active");

      await deactivate(f, f.mate);
      expect(await updateSchedule(
        created.id, f.owner, { name: "Renamed", overrides: forwardTo(f.mate) }, f.db, f.home,
      )).toMatchObject({ name: "Renamed" });
      expect(await updateSchedule(
        created.id, f.mate, { name: "Not theirs", overrides: [] }, f.db, f.home,
      )).toBeNull();
    } finally {
      await f.pool.end();
    }
  });

  test("availability offers only active members of the event type's workspace", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [
        { userId: f.outsider }, { userId: f.former }, { userId: f.mate },
      ]);
      expect((await getEventTypeHosts(id, f.db)).map((host) => host.userId)).toEqual([f.mate]);
      expect((await getEventTypeProfile(id, f.db)).hosts.map((host) => host.name)).toEqual(["mate"]);
      const open = await availability(f).request(slotsQuery);
      expect(((await open.json()) as { all: unknown[] }).all.length).toBeGreaterThan(0);

      await deactivate(f, f.mate);
      const closed = await availability(f).request(slotsQuery);
      expect(closed.status).toBe(200);
      expect(((await closed.json()) as { all: unknown[] }).all).toEqual([]);
    } finally {
      await f.pool.end();
    }
  });

  test("a group link reports a setup problem when a required host is not active", async () => {
    const f = await fixture();
    try {
      await savedEventType(f, [
        { userId: f.owner, role: "required" }, { userId: f.mate, role: "required" },
      ], "group");
      expect((await availability(f).request(slotsQuery)).status).toBe(200);
      await deactivate(f, f.mate);
      const response = await availability(f).request(slotsQuery);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "required_host_schedule_missing" });
      expect((await requestHold(f)).status).toBe(409);
      expect(await heldHosts(f)).toEqual([]);
    } finally {
      await f.pool.end();
    }
  });

  test("holds go only to active members, including through forwarding", async () => {
    const f = await fixture();
    try {
      await savedEventType(f, [{ userId: f.owner }]);
      const setTarget = (userId: string) => f.db.update(schema.schedules)
        .set({ overrides: forwardTo(userId) })
        .where(eq(schema.schedules.userId, f.owner));

      for (const stranger of [f.outsider, f.former]) {
        await setTarget(stranger);
        expect((await requestHold(f)).status).toBe(409);
        expect(await heldHosts(f)).toEqual([]);
      }
      await setTarget(f.mate);
      expect((await requestHold(f)).status).toBe(201);
      expect(await heldHosts(f)).toEqual([f.mate]);
    } finally {
      await f.pool.end();
    }
  });

  test("the hold and booking writes refuse a host who is not an active member", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [{ userId: f.owner }, { userId: f.mate }]);
      for (const stranger of [f.outsider, f.former]) {
        expect((await createHold(id, [stranger], slot, ttl, f.db)).ok).toBe(false);
      }
      const held = await createHold(id, [f.mate], slot, ttl, f.db);
      if (!held.ok) throw new Error("hold refused");
      const holdIds = held.value.map((hold) => hold.id);

      await deactivate(f, f.mate);
      expect(await confirmHold(holdIds, invitee, f.db))
        .toEqual({ ok: false, error: { kind: "not_active" } });
      expect(await f.db.select().from(schema.bookings)).toHaveLength(0);
    } finally {
      await f.pool.end();
    }
  });

  test("round robin books an active host when another was deactivated after the hold", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [{ userId: f.owner }, { userId: f.mate }]);
      const held = await createHold(id, [f.owner, f.mate], slot, ttl, f.db);
      if (!held.ok) throw new Error("hold refused");
      await deactivate(f, f.mate);
      const booked = await confirmHold(held.value.map((hold) => hold.id), invitee, f.db, {
        // The heavier weight would make the deactivated host the winner.
        candidates: [{ userId: f.owner, weight: 1 }, { userId: f.mate, weight: 1000 }],
        history: [{ userId: f.owner, bookedAt: NOW }],
      });
      expect(booked.ok && booked.value.hostUserIds).toEqual([f.owner]);
    } finally {
      await f.pool.end();
    }
  });

  test("a booking moves with an active host and not with a deactivated one", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [{ userId: f.mate }]);
      const held = await createHold(id, [f.mate], slot, ttl, f.db);
      if (!held.ok) throw new Error("hold refused");
      const booked = await confirmHold(held.value.map((hold) => hold.id), invitee, f.db);
      if (!booked.ok) throw new Error("booking refused");
      const load = async () => (await getBookingById(booked.value.bookingId, f.db))!;
      const at = (hours: number) => ({
        start: slot.start.add({ hours }),
        end: slot.end.add({ hours }),
      });

      expect((await rescheduleAuthorizedBooking(bookingDeps(f), await load(), at(1))).ok).toBe(true);
      const pending = await createHold(id, [f.mate], at(2), ttl, f.db);
      if (!pending.ok) throw new Error("hold refused");

      await deactivate(f, f.mate);
      expect(await rescheduleAuthorizedBooking(bookingDeps(f), await load(), at(3)))
        .toMatchObject({ ok: false, status: 409, body: { error: "slot_not_available" } });
      expect(await confirmReschedule(
        booked.value.bookingId, pending.value.map((hold) => hold.id), f.db,
      )).toEqual({ ok: false, error: { kind: "not_active" } });
      expect((await load()).startsAt.toString()).toBe(at(1).start.toString());
    } finally {
      await f.pool.end();
    }
  });

  test("a booking is written only to an active member's calendar", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [{ userId: f.mate }]);
      await f.db.insert(schema.calendarConnections).values({
        userId: f.mate,
        externalCalendarId: "primary",
      });
      const held = await createHold(id, [f.mate], slot, ttl, f.db);
      if (!held.ok) throw new Error("hold refused");
      const booked = await confirmHold(held.value.map((hold) => hold.id), invitee, f.db);
      if (!booked.ok) throw new Error("booking refused");
      const context = (await getInviteContext(booked.value.bookingId, f.db))!;

      const asked: string[] = [];
      const write = () => inviteEmail.syncGoogleEvent(context, "created", {
        getConnection: (eventTypeId, userId) =>
          syncRepo.getWritableConnectionForMember(eventTypeId, userId, f.db),
        // No token, so nothing goes out: reaching this point is the evidence.
        getAccessToken: async (userId) => { asked.push(userId); return null; },
      });
      await write();
      expect(asked).toEqual([f.mate]);

      await deactivate(f, f.mate);
      expect(await write()).toBe(false);
      expect(asked).toEqual([f.mate]);
    } finally {
      await f.pool.end();
    }
  });

  test("copying a playbook leaves out hosts who are not active", async () => {
    const f = await fixture();
    try {
      const id = await savedEventType(f, [
        { userId: f.owner }, { userId: f.former }, { userId: f.outsider },
      ]);
      const actor = { userId: f.owner, workspaceRole: "owner" as const };
      const { engagement } = await createEngagement(f.home, actor, {
        clientName: "Client", name: "Launch", type: "project", status: "active",
        visibility: "workspace", accountLeadUserId: f.owner,
      }, f.db);
      expect(await attachConversationPlaybook(f.home, actor, engagement.id, id, f.db)).toBe("attached");
      const copied = await f.db.select({ userId: schema.eventTypeHosts.userId })
        .from(schema.eventTypeHosts)
        .innerJoin(schema.eventTypes, eq(schema.eventTypes.id, schema.eventTypeHosts.eventTypeId))
        .where(eq(schema.eventTypes.engagementId, engagement.id));
      expect(copied.map((host) => host.userId)).toEqual([f.owner]);
    } finally {
      await f.pool.end();
    }
  });

  test("a playbook that needs an inactive host is not copied", async () => {
    const f = await fixture();
    try {
      const actor = { userId: f.owner, workspaceRole: "owner" as const };
      const { engagement } = await createEngagement(f.home, actor, {
        clientName: "Client", name: "Launch", type: "project", status: "active",
        visibility: "workspace", accountLeadUserId: f.owner,
      }, f.db);
      const copy = async (
        hosts: Parameters<typeof savedEventType>[1],
        mode: Parameters<typeof savedEventType>[2],
      ) => {
        await f.db.delete(schema.eventTypeHosts);
        await f.db.delete(schema.eventTypes);
        const id = await savedEventType(f, hosts, mode);
        const result = await attachConversationPlaybook(f.home, actor, engagement.id, id, f.db);
        const copied = await f.db.select({ userId: schema.eventTypeHosts.userId })
          .from(schema.eventTypes)
          .leftJoin(schema.eventTypeHosts, eq(schema.eventTypes.id, schema.eventTypeHosts.eventTypeId))
          .where(eq(schema.eventTypes.engagementId, engagement.id));
        return { result, copied: copied.map((host) => host.userId) };
      };
      const refused = { result: "required_host_not_active" as const, copied: [] };

      const required = { userId: f.owner, role: "required" as const };
      expect(await copy([required, { userId: f.former, role: "required" }], "group")).toEqual(refused);
      expect(await copy([{ userId: f.former }], "solo")).toEqual(refused);
      expect(await copy([required, { userId: f.former, role: "optional" }], "group"))
        .toEqual({ result: "attached", copied: [f.owner] });
      expect(await copy([], "group")).toMatchObject({ result: "attached" });
    } finally {
      await f.pool.end();
    }
  });

  test("inviting restores a former member and refuses an account from elsewhere", async () => {
    const f = await fixture();
    try {
      const invite = (email: string) =>
        createUserInvitation(f.owner, email, "member", new Date(Date.now() + 60_000), f.home, f.db);
      const membership = async (userId: string) => (await f.db.select()
        .from(schema.workspaceMembers).where(and(
          eq(schema.workspaceMembers.workspaceId, f.home),
          eq(schema.workspaceMembers.userId, userId),
        )))[0];

      expect(await invite("Outsider@example.test")).toBe("account_in_other_workspace");
      expect(await membership(f.outsider)).toBeUndefined();
      expect(await f.db.select().from(schema.userInvitations)).toHaveLength(0);

      expect(await invite("former@example.test")).toMatchObject({ existingUser: true });
      expect((await membership(f.former))?.status).toBe("active");
      expect(await invite("new@example.test")).toMatchObject({ existingUser: false });

      await deactivate(f, f.mate);
      expect(await updateManagedUser(f.owner, f.mate, { status: "active" }, f.home, f.db))
        .toMatchObject({ status: "active" });
      expect((await membership(f.mate))?.status).toBe("active");
    } finally {
      await f.pool.end();
    }
  });
});
