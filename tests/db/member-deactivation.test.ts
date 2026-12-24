import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { Pool } from "pg";
import { getAuth } from "../../src/auth/index";
import { requireSession, type AuthEnv } from "../../src/auth/session";
import { createApiToken } from "../../src/db/profile-repo";
import { updateManagedUser } from "../../src/db/user-management-repo";
import { ensureWorkspaceForUser } from "../../src/db/workspace-repo";
import * as schema from "../../src/db/schema";

const url = process.env.TEST_DATABASE_URL;

// requireSession reads the application database, so these run only when both
// settings name the same one, as they do in CI.
describe.skipIf(!url || process.env.DATABASE_URL !== url)("deactivating a member", () => {
  async function fixture() {
    const pool = new Pool({ connectionString: url });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
    );
    const [first, second] = await db.insert(schema.workspaces).values([
      { name: "First", slug: "default" },
      { name: "Second", slug: "second" },
    ]).returning();
    const [owner, member, both] = await db.insert(schema.users).values([
      { name: "Owner", email: "owner@example.test" },
      { name: "Member", email: "member@example.test" },
      { name: "Both", email: "both@example.test" },
    ]).returning();
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: first!.id, userId: owner!.id, role: "owner" },
      { workspaceId: second!.id, userId: owner!.id, role: "owner" },
      { workspaceId: first!.id, userId: member!.id },
      { workspaceId: first!.id, userId: both!.id, createdAt: new Date("2027-01-01T00:00Z") },
      { workspaceId: second!.id, userId: both!.id, createdAt: new Date("2027-02-01T00:00Z") },
    ]);
    return {
      pool, db, first: first!.id, second: second!.id,
      owner: owner!.id, member: member!.id, both: both!.id,
    };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  const app = new Hono<AuthEnv>();
  app.use("*", requireSession);
  app.get("/whoami", (c) => c.json({ workspaceId: c.get("user").workspaceId }));

  async function signIn(f: Fixture, userId: string) {
    const token = crypto.randomUUID();
    await f.db.insert(schema.sessions).values({
      userId, token, expiresAt: new Date(Date.now() + 3_600_000),
    });
    const { secret, authCookies } = await getAuth().$context;
    const signature = createHmac("sha256", secret).update(token).digest("base64");
    return { cookie: `${authCookies.sessionToken.name}=${encodeURIComponent(`${token}.${signature}`)}` };
  }
  const apiToken = async (f: Fixture, userId: string) => ({
    authorization: `Bearer ${(await createApiToken(userId, "automation", null, f.db)).token}`,
  });
  const open = async (headers: Record<string, string>) => {
    const response = await app.request("/whoami", { headers });
    return { status: response.status, body: await response.json() };
  };
  const setStatus = (f: Fixture, userId: string, workspaceId: string, status: "active" | "inactive") =>
    updateManagedUser(f.owner, userId, { status }, workspaceId, f.db);
  const credentials = async (f: Fixture, userId: string) => ({
    sessions: (await f.db.select().from(schema.sessions).where(eq(schema.sessions.userId, userId))).length,
    tokens: (await f.db.select().from(schema.apiTokens).where(eq(schema.apiTokens.userId, userId))).length,
  });
  const refused = { status: 403, body: { error: "account_inactive" } };

  for (const mode of ["self_hosted", "hosted"] as const) {
    test(`a deactivated member is refused and nothing is created for them (${mode})`, async () => {
      const prior = process.env.CALPACA_DEPLOYMENT_MODE;
      process.env.CALPACA_DEPLOYMENT_MODE = mode;
      const f = await fixture();
      try {
        // Set directly, so the credentials outlive the deactivation.
        const session = await signIn(f, f.member);
        const token = await apiToken(f, f.member);
        for (const headers of [session, token]) {
          expect(await open(headers)).toEqual({ status: 200, body: { workspaceId: f.first } });
        }
        await f.db.update(schema.workspaceMembers).set({ status: "inactive" })
          .where(eq(schema.workspaceMembers.userId, f.member));

        expect(await ensureWorkspaceForUser(f.member, f.db)).toBe("inactive");
        for (const headers of [session, token]) expect(await open(headers)).toEqual(refused);
        expect(await f.db.select().from(schema.workspaces)).toHaveLength(2);
        const rows = await f.db.select().from(schema.workspaceMembers)
          .where(eq(schema.workspaceMembers.userId, f.member));
        expect(rows.map((row) => row.status)).toEqual(["inactive"]);
      } finally {
        if (prior === undefined) delete process.env.CALPACA_DEPLOYMENT_MODE;
        else process.env.CALPACA_DEPLOYMENT_MODE = prior;
        await f.pool.end();
      }
    });
  }

  test("deactivation deletes sessions and tokens, and reactivation needs a new sign-in", async () => {
    const f = await fixture();
    try {
      const session = await signIn(f, f.member);
      const token = await apiToken(f, f.member);
      const colleague = await apiToken(f, f.owner);
      expect(await setStatus(f, f.member, f.first, "inactive")).toMatchObject({ status: "inactive" });
      expect(await credentials(f, f.member)).toEqual({ sessions: 0, tokens: 0 });

      expect(await setStatus(f, f.member, f.first, "active")).toMatchObject({ status: "active" });
      for (const headers of [session, token]) expect((await open(headers)).status).toBe(401);
      expect(await open(await signIn(f, f.member)))
        .toEqual({ status: 200, body: { workspaceId: f.first } });
      expect((await open(colleague)).status).toBe(200);
    } finally {
      await f.pool.end();
    }
  });

  test("changing a role keeps the person signed in", async () => {
    const f = await fixture();
    try {
      const session = await signIn(f, f.member);
      await apiToken(f, f.member);
      await updateManagedUser(f.owner, f.member, { role: "admin" }, f.first, f.db);
      expect(await credentials(f, f.member)).toEqual({ sessions: 1, tokens: 1 });
      expect((await open(session)).status).toBe(200);
    } finally {
      await f.pool.end();
    }
  });

  test("someone in two workspaces loses only the one they were deactivated in", async () => {
    const f = await fixture();
    try {
      const session = await signIn(f, f.both);
      await apiToken(f, f.both);
      // Their credentials open the first workspace, so leaving the second one
      // does not touch them.
      await setStatus(f, f.both, f.second, "inactive");
      expect(await credentials(f, f.both)).toEqual({ sessions: 1, tokens: 1 });
      expect(await open(session)).toEqual({ status: 200, body: { workspaceId: f.first } });
      await setStatus(f, f.both, f.second, "active");

      // Leaving the first one ends them. A new sign-in opens the second.
      await setStatus(f, f.both, f.first, "inactive");
      expect(await credentials(f, f.both)).toEqual({ sessions: 0, tokens: 0 });
      expect(await open(await signIn(f, f.both)))
        .toEqual({ status: 200, body: { workspaceId: f.second } });
    } finally {
      await f.pool.end();
    }
  });
});
