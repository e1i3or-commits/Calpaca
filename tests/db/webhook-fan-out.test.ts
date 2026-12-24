import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { createWebhook, setWebhookActive } from "../../src/db/webhook-repo";
import {
  defaultDeliveryDeps,
  deliverWebhook,
  fanOutBookingWebhooks,
  fanOutPollWebhooks,
  fanOutSuggestionWebhooks,
  type DeliveryJob,
} from "../../src/jobs/webhook-delivery";
import * as schema from "../../src/db/schema";

const url = process.env.TEST_DATABASE_URL;

// The fan-out reads the application database, so these run only when both
// settings name the same one, as they do in CI.
describe.skipIf(!url || process.env.DATABASE_URL !== url)("webhook fan-out", () => {
  /** Two workspaces, each with a booking, a suggestion, a finished poll, and an
   * active and a paused subscription to everything. */
  async function fixture() {
    const pool = new Pool({ connectionString: url });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
    );
    const workspaces = await db.insert(schema.workspaces).values([
      { name: "First", slug: "first" },
      { name: "Second", slug: "second" },
    ]).returning();
    const [host] = await db.insert(schema.users)
      .values({ name: "Host", email: "host@example.test" }).returning();

    const made = [];
    for (const { id: workspaceId, slug } of workspaces) {
      const [eventType] = await db.insert(schema.eventTypes).values({
        workspaceId, ownerUserId: host!.id, slug, title: slug, durationMinutes: 30,
      }).returning();
      const [booking] = await db.insert(schema.bookings).values({
        workspaceId, eventTypeId: eventType!.id, hostUserIds: [host!.id],
        startsAt: new Date("2027-05-03T10:00Z"), endsAt: new Date("2027-05-03T10:30Z"),
        inviteeEmail: `${slug}@example.test`, inviteeName: slug, inviteeTimezone: "UTC",
        rescheduleToken: `r-${slug}`, cancelToken: `c-${slug}`,
      }).returning();
      const [suggestion] = await db.insert(schema.timeSuggestions).values({
        eventTypeId: eventType!.id, inviteeEmail: `${slug}@example.test`,
        inviteeName: slug, inviteeTimezone: "UTC",
        proposedSlots: [{ start: "2027-05-03T10:00:00Z", end: "2027-05-03T10:30:00Z" }],
      }).returning();
      const [poll] = await db.insert(schema.meetingPolls).values({
        workspaceId, ownerUserId: host!.id, publicId: `poll-${slug}`,
        title: `${slug}@example.test`, timezone: "UTC",
      }).returning();
      const [option] = await db.insert(schema.meetingPollOptions).values({
        pollId: poll!.id,
        startsAt: new Date("2027-05-03T10:00Z"), endsAt: new Date("2027-05-03T10:30Z"),
      }).returning();
      await db.update(schema.meetingPolls).set({ finalizedOptionId: option!.id })
        .where(eq(schema.meetingPolls.id, poll!.id));
      const target = { url: `https://${slug}.example.test/hook`, events: ["*"] };
      const hook = await createWebhook(target, db, workspaceId);
      const paused = await createWebhook(target, db, workspaceId);
      await setWebhookActive(paused.id, false, db, workspaceId);
      made.push({
        slug, hook: hook.id, workspaceId,
        booking: booking!.id, suggestion: suggestion!.id, poll: poll!.id,
      });
    }
    return { pool, db, first: made[0]!, second: made[1]! };
  }
  type Made = Awaited<ReturnType<typeof fixture>>["first"];

  const fanOutAll = async (from: Made) => [
    ...await fanOutBookingWebhooks(from.booking, "created"),
    ...await fanOutBookingWebhooks(from.booking, "cancelled"),
    ...await fanOutSuggestionWebhooks(from.suggestion),
    ...await fanOutPollWebhooks(from.poll),
  ];

  test("an event goes to the active subscriptions of its own workspace only", async () => {
    const f = await fixture();
    try {
      for (const from of [f.first, f.second]) {
        const jobs = await fanOutAll(from);
        expect(jobs.map((job) => job.webhookId)).toEqual(Array(4).fill(from.hook));
        for (const job of jobs) {
          expect(job.workspaceId).toBe(from.workspaceId);
          expect(job.body).toContain(`${from.slug}@example.test`);
        }
        expect(await f.db.select().from(schema.webhookDeliveries)
          .where(eq(schema.webhookDeliveries.webhookId, from.hook))).toHaveLength(4);
      }
    } finally {
      await f.pool.end();
    }
  });

  test("a delivery is sent only when its event and webhook share a workspace", async () => {
    const f = await fixture();
    try {
      let status = 204;
      const sent: string[] = [];
      /** Runs one attempt the way the worker does, with only the request faked. */
      const attempt = async (job: DeliveryJob) => {
        sent.length = 0;
        const thrown = await deliverWebhook(job, { retryCount: 0, retryLimit: 8 }, {
          ...defaultDeliveryDeps,
          fetch: async (input) => {
            sent.push(String(input));
            return new Response(null, { status });
          },
        }).then(() => null, (error: Error) => error.message);
        const [row] = await f.db.select().from(schema.webhookDeliveries)
          .where(eq(schema.webhookDeliveries.id, job.deliveryId));
        return { sent: [...sent], thrown, status: row!.status, error: row!.lastError };
      };
      const delivered = {
        sent: ["https://first.example.test/hook"], thrown: null, status: "delivered", error: null,
      };
      const refused = (error: string) => ({ sent: [], thrown: null, status: "failed", error });
      /** As queued by a version that did not record the workspace. */
      const older = (job: DeliveryJob): DeliveryJob => ({ ...job, workspaceId: undefined });
      const addressedTo = async (job: DeliveryJob, webhookId: string) => {
        await f.db.update(schema.webhookDeliveries).set({ webhookId })
          .where(eq(schema.webhookDeliveries.id, job.deliveryId));
        return { ...job, webhookId };
      };

      const [retried, ...jobs] = await fanOutAll(f.first);
      status = 503;
      const failed = await attempt(retried!);
      expect(failed).toMatchObject({ status: "pending", error: "HTTP 503" });
      expect(failed.thrown).toContain("HTTP 503");
      status = 204;
      expect(await attempt(retried!)).toEqual(delivered);
      for (const job of jobs) expect(await attempt(job)).toEqual(delivered);
      for (const job of await fanOutAll(f.first)) {
        expect(await attempt(older(job))).toEqual(delivered);
      }

      const different = refused("Not sent: the event belongs to a different workspace");
      for (const job of await fanOutAll(f.first)) {
        const misaddressed = await addressedTo(job, f.second.hook);
        expect(await attempt(misaddressed)).toEqual(different);
        expect(await attempt(older(misaddressed))).toEqual(different);
      }

      // Nothing left to tell which workspace the event came from.
      const unknown = refused("Not sent: the event's workspace could not be confirmed");
      const orphans = await fanOutAll(f.first);
      const done = await fanOutAll(f.first);
      for (const job of done) expect(await attempt(older(job))).toEqual(delivered);
      await f.db.delete(schema.bookings).where(eq(schema.bookings.id, f.first.booking));
      await f.db.delete(schema.timeSuggestions)
        .where(eq(schema.timeSuggestions.id, f.first.suggestion));
      await f.db.delete(schema.meetingPolls).where(eq(schema.meetingPolls.id, f.first.poll));
      for (const job of orphans) {
        expect(await attempt(older(job))).toEqual(unknown);
      }
      // One that already succeeded stays delivered if its job runs again.
      for (const job of done) {
        expect(await attempt(older(job))).toEqual({ ...delivered, sent: [] });
      }
      status = 503;
      expect(await attempt(done[0]!)).toMatchObject({ status: "delivered", error: null });
    } finally {
      await f.pool.end();
    }
  });
});
