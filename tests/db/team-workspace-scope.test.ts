import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { adminRoutes } from "../../src/api/routes/admin";
import { routingRoutes } from "../../src/api/routes/routing";
import { createApiToken } from "../../src/db/profile-repo";
import * as schema from "../../src/db/schema";

const url = process.env.TEST_DATABASE_URL;

// The routes read the application database, so these run only when both
// settings name the same one, as they do in CI.
describe.skipIf(!url || process.env.DATABASE_URL !== url)("teams belong to one workspace", () => {
  async function fixture() {
    const pool = new Pool({ connectionString: url });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
    );
    const [home, other] = await db.insert(schema.workspaces).values([
      { name: "Home", slug: "default" }, { name: "Other", slug: "other" },
    ]).returning();
    const [owner, mate, former, outsider] = await db.insert(schema.users).values(
      ["owner", "mate", "former", "outsider"].map((name) => ({ name, email: `${name}@example.test` })),
    ).returning();
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: home!.id, userId: owner!.id, role: "owner" },
      { workspaceId: home!.id, userId: mate!.id },
      { workspaceId: home!.id, userId: former!.id, status: "inactive" },
      { workspaceId: other!.id, userId: outsider!.id, role: "owner" },
    ]);
    const [homeTeam, otherTeam] = await db.insert(schema.teams).values([
      { workspaceId: home!.id, name: "Home team", slug: "team" },
      { workspaceId: other!.id, name: "Other team", slug: "team" },
    ]).returning();
    // The mate also sits on the other workspace's team, as its admin.
    await db.insert(schema.teamMembers).values([
      { teamId: otherTeam!.id, userId: outsider!.id, isAdmin: true },
      { teamId: otherTeam!.id, userId: mate!.id, isAdmin: true },
    ]);
    const as = async (userId: string) => {
      const created = await createApiToken(userId, home!.id, "test", null, db);
      if (typeof created === "string") throw new Error("token refused");
      const { token } = created;
      return async (path: string, method = "GET", body?: unknown) => {
        const app = path.startsWith("/api/me/routing") ? routingRoutes : adminRoutes;
        const response = await app.request(path, {
          method,
          headers: { authorization: `Bearer ${token}` },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: response.status, body: await response.json() };
      };
    };
    const roster = async (teamId: string) => (await db.select().from(schema.teamMembers)
      .where(eq(schema.teamMembers.teamId, teamId))).map((row) => `${row.userId}:${row.isAdmin}`).sort();
    return {
      pool, db, as, roster, homeTeam: homeTeam!.id, otherTeam: otherTeam!.id,
      owner: owner!.id, mate: mate!.id, former: former!.id, outsider: outsider!.id,
    };
  }

  test("a team of another workspace can't be read, changed or used", async () => {
    const f = await fixture();
    try {
      const before = await f.roster(f.otherTeam);
      const members = `/api/me/teams/${f.otherTeam}/members`;
      const eventType = {
        slug: "call", title: "Call", durationMinutes: 30, bufferBeforeMin: 0, bufferAfterMin: 0,
        minimumNoticeMin: 0, rollingWindowDays: 14, mode: "solo", scheduleId: null,
        teamId: f.otherTeam,
      };
      const missing = { status: 404, body: { error: "team_not_found" } };
      // One is a workspace admin, the other an admin of that very team.
      for (const userId of [f.owner, f.mate]) {
        const call = await f.as(userId);
        expect(await call(members)).toEqual(missing);
        expect(await call(members, "POST", { userId })).toEqual(missing);
        expect(await call(`${members}/${f.outsider}`, "PATCH", { isAdmin: false })).toEqual(missing);
        expect(await call(`${members}/${f.outsider}`, "DELETE")).toEqual(missing);
        expect(await call("/api/me/event-types", "POST", {
          ...eventType, hosts: [{ userId, role: "member", weight: 100 }],
        })).toEqual(missing);
        expect(await call("/api/me/routing-forms", "POST", {
          slug: "form", teamId: f.otherTeam, rules: [],
          fields: [{ key: "size", label: "Size", type: "text", required: true }],
        })).toEqual(missing);
      }
      expect(await f.roster(f.otherTeam)).toEqual(before);
    } finally {
      await f.pool.end();
    }
  });

  test("a team accepts active members of its workspace", async () => {
    const f = await fixture();
    try {
      const call = await f.as(f.owner);
      const members = `/api/me/teams/${f.homeTeam}/members`;
      for (const userId of [f.outsider, f.former, crypto.randomUUID()]) {
        expect(await call(members, "POST", { userId }))
          .toEqual({ status: 400, body: { error: "not_active_member" } });
      }
      for (const userId of [f.owner, f.mate]) {
        expect((await call(members, "POST", { userId })).status).toBe(201);
      }
      expect((await call(`${members}/${f.owner}`, "PATCH", { isAdmin: true })).status).toBe(200);
      expect(await (await f.as(f.mate))(members)).toMatchObject({ status: 200 });
      expect((await call(`${members}/${f.mate}`, "DELETE")).status).toBe(200);
      expect(await f.roster(f.homeTeam)).toEqual([`${f.owner}:true`]);
    } finally {
      await f.pool.end();
    }
  });
});
