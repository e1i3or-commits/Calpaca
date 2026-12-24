import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { organizerAccessToken } from "../../src/api/routes/onboarding-meetings";
import * as schema from "../../src/db/schema";

const url = process.env.TEST_DATABASE_URL;

test.skipIf(!url || process.env.DATABASE_URL !== url)(
  "meeting notes use the calendar of an active member of that workspace only",
  async () => {
    const pool = new Pool({ connectionString: url });
    const db = drizzle(pool, { schema });
    try {
      await migrate(db, { migrationsFolder: "drizzle" });
      await db.execute(
        sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
      );
      const [home, other] = await db.insert(schema.workspaces).values([
        { name: "Home", slug: "home" }, { name: "Other", slug: "other" },
      ]).returning();
      const [organizer] = await db.insert(schema.users)
        .values({ name: "Organizer", email: "organizer@example.test" }).returning();
      const userId = organizer!.id;
      await db.insert(schema.workspaceMembers).values({ workspaceId: home!.id, userId });
      await db.insert(schema.calendarConnections).values({ userId, externalCalendarId: "primary" });
      await db.insert(schema.accounts).values({
        userId, providerId: "google", accountId: "organizer", accessToken: "synthetic",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
      });

      expect(await organizerAccessToken(userId, home!.id)).toBe("synthetic");
      expect(await organizerAccessToken(userId, other!.id)).toBeNull();
      await db.update(schema.workspaceMembers).set({ status: "inactive" })
        .where(eq(schema.workspaceMembers.userId, userId));
      expect(await organizerAccessToken(userId, home!.id)).toBeNull();
    } finally {
      await pool.end();
    }
  },
);
