import { describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { and, eq, sql } from "drizzle-orm";
import { Temporal } from "@js-temporal/polyfill";
import * as schema from "../../src/db/schema";
import { confirmHold, confirmReschedule, createHold } from "../../src/db/holds-repo";
import { getBookingById, rebuildProjection } from "../../src/db/booking-repo";

/**
 * Integration coverage for the transactional hold/confirm path against a
 * real Postgres instance (same convention as tests/db/booking-repo.test.ts):
 * SKIPs cleanly without TEST_DATABASE_URL, runs migrations programmatically,
 * and truncates affected tables before the test so it's idempotent against a
 * database of unknown state.
 */
describe.skipIf(!process.env.TEST_DATABASE_URL)("holds-repo", () => {
  async function setup() {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const db = drizzle(pool, { schema });

    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.holds}, ${schema.bookingEvents}, ${schema.bookings}, ${schema.eventTypes}, ${schema.users} restart identity cascade`,
    );

    const [eventType] = await db
      .insert(schema.eventTypes)
      .values({ slug: "test-event", title: "Test event", durationMinutes: 30 })
      .returning();
    if (!eventType) throw new Error("failed to insert event type fixture");

    const hostRows = await db
      .insert(schema.users)
      .values([
        { email: "host1@example.com", name: "Host One" },
        { email: "host2@example.com", name: "Host Two" },
        { email: "host3@example.com", name: "Host Three" },
      ])
      .returning();
    const [host1, host2, host3] = hostRows;
    if (!host1 || !host2 || !host3) throw new Error("failed to insert host fixtures");
    await db.insert(schema.workspaceMembers).values(
      hostRows.map((host) => ({ workspaceId: eventType.workspaceId, userId: host.id })),
    );

    return { pool, db, eventType, host1, host2, host3 };
  }

  const slot = {
    start: Temporal.Instant.from("2027-05-01T10:00Z"),
    end: Temporal.Instant.from("2027-05-01T10:30Z"),
  };
  const ttl = Temporal.Duration.from({ minutes: 10 });
  const invitee = { email: "invitee@example.com", name: "Invitee", timezone: "UTC" };

  test("two concurrent createHold calls for the same host+slot produce exactly one winner", async () => {
    const { pool, db, eventType, host1 } = await setup();

    try {
      const [resultA, resultB] = await Promise.all([
        createHold(eventType.id, [host1.id], slot, ttl, db),
        createHold(eventType.id, [host1.id], slot, ttl, db),
      ]);

      const outcomes = [resultA, resultB];
      const winners = outcomes.filter((r) => r.ok);
      const losers = outcomes.filter((r) => !r.ok);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      if (!losers[0]?.ok) expect(losers[0]?.error).toEqual({ kind: "slot_taken" });

      const rows = await db
        .select()
        .from(schema.holds)
        .where(eq(schema.holds.hostUserId, host1.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("active");
    } finally {
      await pool.end();
    }
  });

  test("capacity event admits only the configured number of concurrent holds", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      await db.update(schema.eventTypes).set({ capacity: 2 })
        .where(eq(schema.eventTypes.id, eventType.id));
      const outcomes = await Promise.all([
        createHold(eventType.id, [host1.id], slot, ttl, db),
        createHold(eventType.id, [host1.id], slot, ttl, db),
        createHold(eventType.id, [host1.id], slot, ttl, db),
      ]);
      expect(outcomes.filter((result) => result.ok)).toHaveLength(2);
      expect(outcomes.filter((result) => !result.ok)).toHaveLength(1);
      expect(await db.select().from(schema.holds)).toHaveLength(2);
    } finally {
      await pool.end();
    }
  });

  test("overlapping claims across event types cannot double-book a host", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const [otherEventType] = await db.insert(schema.eventTypes).values({
        slug: "other-event",
        title: "Other event",
        durationMinutes: 30,
      }).returning();
      if (!otherEventType) throw new Error("failed to insert event type");

      const first = await createHold(eventType.id, [host1.id], slot, ttl, db);
      const overlapping = await createHold(otherEventType.id, [host1.id], {
        start: slot.start.add({ minutes: 15 }),
        end: slot.end.add({ minutes: 15 }),
      }, ttl, db);

      expect(first.ok).toBe(true);
      expect(overlapping).toEqual({ ok: false, error: { kind: "slot_taken" } });
    } finally {
      await pool.end();
    }
  });

  test("confirm after expiry fails", async () => {
    const { pool, db, eventType, host1 } = await setup();

    try {
      const expiredTtl = Temporal.Duration.from({ seconds: -60 });
      const created = await createHold(eventType.id, [host1.id], slot, expiredTtl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
      );
      expect(confirmed).toEqual({ ok: false, error: { kind: "expired" } });

      const rows = await db.select().from(schema.holds).where(eq(schema.holds.hostUserId, host1.id));
      expect(rows[0]?.status).toBe("active");
    } finally {
      await pool.end();
    }
  });

  test("confirmHold creates a booking and marks the hold confirmed", async () => {
    const { pool, db, eventType, host1 } = await setup();

    try {
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;
      expect(confirmed.value.hostUserIds).toEqual([host1.id]);

      const [booking] = await db
        .select()
        .from(schema.bookings)
        .where(eq(schema.bookings.id, confirmed.value.bookingId));
      expect(booking?.status).toBe("confirmed");

      const [holdRow] = await db.select().from(schema.holds).where(eq(schema.holds.hostUserId, host1.id));
      expect(holdRow?.status).toBe("confirmed");

      const secondConfirm = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
      );
      expect(secondConfirm).toEqual({ ok: false, error: { kind: "not_active" } });
    } finally {
      await pool.end();
    }
  });

  test("confirmHold rejects a hold scoped to another event type", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const [otherEventType] = await db.insert(schema.eventTypes).values({
        slug: "other-event",
        title: "Other event",
        durationMinutes: 30,
      }).returning();
      if (!otherEventType) throw new Error("failed to insert event type");
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      if (!created.ok) throw new Error("failed to create hold");

      const confirmed = await confirmHold(
        created.value.map((hold) => hold.id),
        invitee,
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { eventTypeId: otherEventType.id },
      );
      expect(confirmed).toEqual({ ok: false, error: { kind: "not_found" } });
      expect(await db.select().from(schema.bookings)).toHaveLength(0);
    } finally {
      await pool.end();
    }
  });

  test("a one-off offer can be redeemed by only one concurrent confirmation", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      await db.update(schema.eventTypes).set({ capacity: 2 })
        .where(eq(schema.eventTypes.id, eventType.id));
      const [first, second] = await Promise.all([
        createHold(eventType.id, [host1.id], slot, ttl, db),
        createHold(eventType.id, [host1.id], slot, ttl, db),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;

      const publicId = "single-use-test";
      await db.insert(schema.oneOffOffers).values({
        publicId,
        workspaceId: eventType.workspaceId,
        ownerUserId: host1.id,
        eventTypeId: eventType.id,
        title: "Reserved time",
        slots: [{ start: slot.start.toString(), end: slot.end.toString() }],
        expiresAt: new Date("2028-01-01T00:00:00Z"),
      });

      const results = await Promise.all([
        confirmHold(first.value.map((hold) => hold.id), invitee, db, undefined, undefined, undefined, undefined, publicId),
        confirmHold(second.value.map((hold) => hold.id), { ...invitee, email: "other@example.com" }, db, undefined, undefined, undefined, undefined, publicId),
      ]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toEqual([
        { ok: false, error: { kind: "offer_unavailable" } },
      ]);

      const [offer] = await db.select().from(schema.oneOffOffers)
        .where(eq(schema.oneOffOffers.publicId, publicId));
      expect(offer?.status).toBe("booked");
      expect(offer?.bookingId).not.toBeNull();
    } finally {
      await pool.end();
    }
  });

  test("group hold rollback when one host is contended", async () => {
    const { pool, db, eventType, host1, host2 } = await setup();

    try {
      const contended = await createHold(eventType.id, [host2.id], slot, ttl, db);
      expect(contended.ok).toBe(true);

      const group = await createHold(eventType.id, [host1.id, host2.id], slot, ttl, db);
      expect(group).toEqual({ ok: false, error: { kind: "slot_taken" } });

      const host1Rows = await db.select().from(schema.holds).where(eq(schema.holds.hostUserId, host1.id));
      expect(host1Rows).toHaveLength(0);

      const host2Rows = await db.select().from(schema.holds).where(eq(schema.holds.hostUserId, host2.id));
      expect(host2Rows).toHaveLength(1);
    } finally {
      await pool.end();
    }
  });

  test("rescheduling onto an OOO forward target reassigns the booking", async () => {
    const { pool, db, eventType, host1, host2 } = await setup();
    try {
      const original = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(original.ok).toBe(true);
      if (!original.ok) return;
      const confirmed = await confirmHold(
        original.value.map((hold) => hold.id),
        invitee,
        db,
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      const movedSlot = {
        start: slot.start.add({ hours: 24 }),
        end: slot.end.add({ hours: 24 }),
      };
      const forwarded = await createHold(eventType.id, [host2.id], movedSlot, ttl, db);
      expect(forwarded.ok).toBe(true);
      if (!forwarded.ok) return;
      const moved = await confirmReschedule(
        confirmed.value.bookingId,
        forwarded.value.map((hold) => hold.id),
        db,
      );
      expect(moved.ok).toBe(true);
      if (!moved.ok) return;
      expect(moved.value.hostUserIds).toEqual([host2.id]);

      const events = await db
        .select({ kind: schema.bookingEvents.kind })
        .from(schema.bookingEvents)
        .where(eq(schema.bookingEvents.bookingId, confirmed.value.bookingId));
      expect(events.map((event) => event.kind)).toEqual([
        "created",
        "rescheduled",
        "reassigned",
      ]);
    } finally {
      await pool.end();
    }
  });

  test("guests persist on the booking row and survive a projection rebuild", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ["a@example.com", "b@example.com"],
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      const row = await getBookingById(confirmed.value.bookingId, db);
      expect(row?.guestEmails).toEqual(["a@example.com", "b@example.com"]);

      // The log is the source of truth, so a rebuild must not lose them.
      await rebuildProjection(confirmed.value.bookingId, db);
      const rebuilt = await getBookingById(confirmed.value.bookingId, db);
      expect(rebuilt?.guestEmails).toEqual(["a@example.com", "b@example.com"]);
    } finally {
      await pool.end();
    }
  });

  test("a booking with no guests stores an empty list, never null", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;
      const row = await getBookingById(confirmed.value.bookingId, db);
      expect(row?.guestEmails).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  // The two tests above only prove guestEmails lands on the bookings row,
  // which confirmHold's INSERT populates directly — that path never touches
  // appendEvent or serializePayload. These two exercise the event log
  // itself, the same way getAssignmentExplanationForUser reads a raw
  // payload back: without this, deleting the guestEmails spread from
  // serializePayload would still pass every other test (this is exactly the
  // silent-drop failure mode the brief attributes to the `meeting` key).
  test("the stored created-event payload carries guestEmails, not just the projection row", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ["a@example.com", "b@example.com"],
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      const [eventRow] = await db
        .select({ payload: schema.bookingEvents.payload })
        .from(schema.bookingEvents)
        .where(and(
          eq(schema.bookingEvents.bookingId, confirmed.value.bookingId),
          eq(schema.bookingEvents.kind, "created"),
        ));
      const payload = eventRow?.payload as Record<string, unknown> | undefined;
      expect(payload?.["guestEmails"]).toEqual(["a@example.com", "b@example.com"]);

      // rebuildProjection re-derives state by loading and deserializing every
      // event in the log; it succeeding here proves the round trip doesn't
      // choke on a guestEmails-bearing payload. It can't assert the decoded
      // *value*, though — guestEmails isn't part of BookingState, so no
      // exported reader returns a deserialized BookingEvent carrying it (see
      // task report for why loadEvents/deserializeEvent aren't exported for
      // this test).
      const rebuilt = await rebuildProjection(confirmed.value.bookingId, db);
      expect(rebuilt.ok).toBe(true);
    } finally {
      await pool.end();
    }
  });

  test("a booking with no guests writes no guestEmails key into the stored payload at all", async () => {
    const { pool, db, eventType, host1 } = await setup();
    try {
      const created = await createHold(eventType.id, [host1.id], slot, ttl, db);
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const confirmed = await confirmHold(
        created.value.map((h) => h.id),
        invitee,
        db,
      );
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok) return;

      const [eventRow] = await db
        .select({ payload: schema.bookingEvents.payload })
        .from(schema.bookingEvents)
        .where(and(
          eq(schema.bookingEvents.bookingId, confirmed.value.bookingId),
          eq(schema.bookingEvents.kind, "created"),
        ));
      const payload = eventRow?.payload as Record<string, unknown> | undefined;
      expect(Object.prototype.hasOwnProperty.call(payload ?? {}, "guestEmails")).toBe(false);

      // Absence of the key must still deserialize cleanly, not throw.
      const rebuilt = await rebuildProjection(confirmed.value.bookingId, db);
      expect(rebuilt.ok).toBe(true);
    } finally {
      await pool.end();
    }
  });
});
