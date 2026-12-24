import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { createWebhook, setWebhookActive } from "../../src/db/webhook-repo";
import { fanOutBookingWebhooks, fanOutSuggestionWebhooks } from "../../src/jobs/webhook-delivery";
import * as schema from "../../src/db/schema";

const url = process.env.TEST_DATABASE_URL;

// The fan-out reads the application database, so these run only when both
// settings name the same one, as they do in CI.
describe.skipIf(!url || process.env.DATABASE_URL !== url)("webhook fan-out", () => {
  test("an event goes to the active subscriptions of its own workspace only", async () => {
    const pool = new Pool({ connectionString: url });
    const db = drizzle(pool, { schema });
    try {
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
        const target = { url: `https://${slug}.example.test/hook`, events: ["*"] };
        const hook = await createWebhook(target, db, workspaceId);
        const paused = await createWebhook(target, db, workspaceId);
        await setWebhookActive(paused.id, false, db, workspaceId);
        made.push({ slug, hook: hook.id, booking: booking!.id, suggestion: suggestion!.id });
      }

      for (const { slug, hook, booking, suggestion } of made) {
        const jobs = [
          ...await fanOutBookingWebhooks(booking, "created"),
          ...await fanOutBookingWebhooks(booking, "cancelled"),
          ...await fanOutSuggestionWebhooks(suggestion),
        ];
        expect(jobs.map((job) => job.webhookId)).toEqual([hook, hook, hook]);
        for (const job of jobs) expect(job.body).toContain(`${slug}@example.test`);
        expect(await db.select().from(schema.webhookDeliveries)
          .where(eq(schema.webhookDeliveries.webhookId, hook))).toHaveLength(3);
      }
    } finally {
      await pool.end();
    }
  });
});
