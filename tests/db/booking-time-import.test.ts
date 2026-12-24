import { describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Temporal } from "@js-temporal/polyfill";
import type { GoogleEvent } from "@calpaca/core";
import * as schema from "../../src/db/schema";
import { importBookingTimeChanges, recordCalendarWrite } from "../../src/db/booking-time-import";
import { listBookingsNeedingReminder } from "../../src/db/booking-repo";
import { updateManagedUser } from "../../src/db/user-management-repo";
import { overlap, type Db } from "./overlap";

/**
 * A standard booking moved by its organizer in Google Calendar takes the new
 * time, so the 24-hour reminder follows the meeting instead of the slot it
 * was booked into.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)("importBookingTimeChanges", () => {
  const HOUR = 3_600_000;

  async function setup() {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.bookingCalendarObservations}, ${schema.calendarConnections}, ${schema.bookingEvents}, ${schema.bookings}, ${schema.eventTypes}, ${schema.users} restart identity cascade`,
    );

    const [organizer] = await db.insert(schema.users).values({ email: "Host@Example.com", name: "Host" }).returning();
    const [colleague] = await db.insert(schema.users).values({ email: "colleague@example.com", name: "Colleague" }).returning();
    const [eventType] = await db
      .insert(schema.eventTypes)
      .values({ slug: "intro", title: "Intro", durationMinutes: 30 })
      .returning();
    const [connection] = await db
      .insert(schema.calendarConnections)
      .values({ userId: organizer!.id, externalCalendarId: "primary" })
      .returning();
    const [colleagueConnection] = await db
      .insert(schema.calendarConnections)
      .values({ userId: colleague!.id, externalCalendarId: "primary" })
      .returning();

    const now = Date.now();
    const bookedAt = new Date(now - 72 * HOUR);
    const originalStart = new Date(now + 12 * HOUR);
    const movedStart = new Date(now + 48 * HOUR);

    const [booking] = await db
      .insert(schema.bookings)
      .values({
        eventTypeId: eventType!.id,
        startsAt: originalStart,
        endsAt: new Date(originalStart.getTime() + HOUR / 2),
        inviteeEmail: "invitee@example.com",
        inviteeName: "Invitee",
        inviteeTimezone: "UTC",
        hostUserIds: [organizer!.id, colleague!.id],
        status: "confirmed",
        rescheduleToken: "r",
        cancelToken: "c",
        googleEventId: "evt-1",
      })
      .returning();
    await db.insert(schema.workspaceMembers).values(
      [organizer!, colleague!].map((user) => ({ workspaceId: booking!.workspaceId, userId: user.id })),
    );
    await db.insert(schema.bookingEvents).values({
      bookingId: booking!.id,
      kind: "created",
      payload: {
        startsAt: originalStart.toISOString(),
        endsAt: new Date(originalStart.getTime() + HOUR / 2).toISOString(),
        hostUserIds: [organizer!.id, colleague!.id],
      },
      createdAt: bookedAt,
    });

    /** The organizer's copy of the event after they dragged it in Google. */
    function movedEvent(overrides: Partial<GoogleEvent> = {}): GoogleEvent {
      return {
        id: "evt-1",
        etag: '"v2"',
        updated: new Date(now - HOUR).toISOString(),
        status: "confirmed",
        organizer: { email: "host@example.com" },
        start: { dateTime: movedStart.toISOString() },
        end: { dateTime: new Date(movedStart.getTime() + HOUR / 2).toISOString() },
        ...overrides,
      };
    }

    async function current() {
      const [row] = await db.select().from(schema.bookings).where(eq(schema.bookings.id, booking!.id));
      return row!;
    }

    const reminderDue = () =>
      listBookingsNeedingReminder(Temporal.Now.instant(), Temporal.Duration.from({ hours: 24 }), db);

    return {
      pool, db, booking: booking!, connection: connection!, colleagueConnection: colleagueConnection!,
      originalStart, movedStart, movedEvent, current, reminderDue,
    };
  }

  test("a move in the organizer's calendar becomes the booking time and drops the stale reminder", async () => {
    const f = await setup();
    try {
      expect(await f.reminderDue()).toEqual([f.booking.id]);

      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);

      const row = await f.current();
      expect(row.startsAt.toISOString()).toBe(f.movedStart.toISOString());
      const moves = (await f.db.select().from(schema.bookingEvents).where(eq(schema.bookingEvents.bookingId, f.booking.id)))
        .filter((e) => e.kind === "rescheduled");
      expect(moves).toHaveLength(1);
      expect(moves[0]!.payload).toMatchObject({ calendarObserved: true });
      expect(await f.reminderDue()).toEqual([]);
    } finally {
      await f.pool.end();
    }
  });

  test("attendee copies, other events and older versions are ignored", async () => {
    const f = await setup();
    try {
      await importBookingTimeChanges(f.colleagueConnection.id, [f.movedEvent()], f.db);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent({ id: "unrelated" })], f.db);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent({ organizer: { email: "someone@else.com" } })], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.originalStart.toISOString());

      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);
      const stale = f.movedEvent({
        updated: new Date(Date.now() - 2 * 3_600_000).toISOString(),
        start: { dateTime: f.originalStart.toISOString() },
        end: { dateTime: new Date(f.originalStart.getTime() + 1_800_000).toISOString() },
      });
      await importBookingTimeChanges(f.connection.id, [stale], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.movedStart.toISOString());
    } finally {
      await f.pool.end();
    }
  });

  test("only an active member of the booking's workspace moves it from Google", async () => {
    const f = await setup();
    try {
      const organizer = eq(schema.workspaceMembers.userId, f.connection.userId);
      await f.db.update(schema.workspaceMembers).set({ status: "inactive" }).where(organizer);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.originalStart.toISOString());
      expect(await f.db.select().from(schema.bookingCalendarObservations)).toHaveLength(0);

      // Being active in some other workspace is not enough.
      const [elsewhere] = await f.db.insert(schema.workspaces)
        .values({ name: "Elsewhere", slug: `elsewhere-${crypto.randomUUID()}` }).returning();
      await f.db.insert(schema.workspaceMembers)
        .values({ workspaceId: elsewhere!.id, userId: f.connection.userId });
      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.originalStart.toISOString());

      await f.db.update(schema.workspaceMembers).set({ status: "active" }).where(organizer);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent()], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.movedStart.toISOString());
    } finally {
      await f.pool.end();
    }
  });

  for (const first of ["deactivation", "move"] as const) {
    test(`a move and a deactivation at the same moment: the ${first} is first`, async () => {
      const f = await setup();
      try {
        const admin = f.colleagueConnection.userId;
        await f.db.update(schema.workspaceMembers).set({ role: "admin" })
          .where(eq(schema.workspaceMembers.userId, admin));
        const deactivate = (db: Db) => updateManagedUser(
          admin, f.connection.userId, { status: "inactive" }, f.booking.workspaceId, db,
        );
        const move = (db: Db) =>
          importBookingTimeChanges(f.connection.id, [f.movedEvent()], db);

        const [, , waited] = first === "deactivation"
          ? await overlap(f.db, deactivate, () => move(f.db))
          : await overlap(f.db, move, () => deactivate(f.db));
        const [membership] = await f.db.select().from(schema.workspaceMembers)
          .where(eq(schema.workspaceMembers.userId, f.connection.userId));
        expect(membership!.status).toBe("inactive");
        expect((await f.current()).startsAt.toISOString())
          .toBe((first === "deactivation" ? f.originalStart : f.movedStart).toISOString());
        expect(waited).toBe(true);
      } finally {
        await f.pool.end();
      }
    });
  }

  test("a Calpaca reschedule not yet written to Google is not reverted by the old event", async () => {
    const f = await setup();
    try {
      const calpacaStart = new Date(Date.now() + 30 * 3_600_000);
      await f.db.insert(schema.bookingEvents).values({
        bookingId: f.booking.id,
        kind: "rescheduled",
        payload: {
          startsAt: calpacaStart.toISOString(),
          endsAt: new Date(calpacaStart.getTime() + 1_800_000).toISOString(),
        },
      });
      await f.db.update(schema.bookings)
        .set({ startsAt: calpacaStart, endsAt: new Date(calpacaStart.getTime() + 1_800_000) })
        .where(eq(schema.bookings.id, f.booking.id));

      const stillOld = f.movedEvent({
        updated: new Date().toISOString(),
        start: { dateTime: f.originalStart.toISOString() },
        end: { dateTime: new Date(f.originalStart.getTime() + 1_800_000).toISOString() },
      });
      await importBookingTimeChanges(f.connection.id, [stillOld], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(calpacaStart.toISOString());

      // Once Calpaca's patch lands, a later organizer edit imports again.
      await recordCalendarWrite(f.booking.id, { updated: new Date().toISOString(), etag: '"v3"' }, f.db);
      await importBookingTimeChanges(f.connection.id, [f.movedEvent({ updated: new Date(Date.now() + 60_000).toISOString() })], f.db);
      expect((await f.current()).startsAt.toISOString()).toBe(f.movedStart.toISOString());
    } finally {
      await f.pool.end();
    }
  });
});
