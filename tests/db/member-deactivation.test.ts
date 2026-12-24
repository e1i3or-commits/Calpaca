import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Temporal } from "@js-temporal/polyfill";
import { Hono } from "hono";
import { Pool } from "pg";
import { getAuth } from "../../src/auth/index";
import { requireSession, type AuthEnv } from "../../src/auth/session";
import { createApiToken } from "../../src/db/profile-repo";
import { confirmHold, confirmReschedule, createHold } from "../../src/db/holds-repo";
import { createUserInvitation, updateManagedUser } from "../../src/db/user-management-repo";
import { ensureWorkspaceForUser } from "../../src/db/workspace-repo";
import * as schema from "../../src/db/schema";
import { overlap, type Db } from "./overlap";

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
      { workspaceId: first!.id, userId: owner!.id, role: "owner", createdAt: new Date("2027-01-01T00:00Z") },
      { workspaceId: second!.id, userId: owner!.id, role: "owner", createdAt: new Date("2027-02-01T00:00Z") },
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
  const apiToken = async (f: Fixture, userId: string) => {
    const created = await createApiToken(userId, f.first, "automation", null, f.db);
    if (typeof created === "string") throw new Error("token refused");
    return { authorization: `Bearer ${created.token}` };
  };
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

  test("memberships from the same moment always open the same workspace", async () => {
    const f = await fixture();
    try {
      const [low, high] = [f.first, f.second].sort();
      for (const order of [[low!, high!], [high!, low!]]) {
        await f.db.delete(schema.workspaceMembers)
          .where(eq(schema.workspaceMembers.userId, f.both));
        for (const workspaceId of order) {
          await f.db.insert(schema.workspaceMembers).values({
            workspaceId, userId: f.both, createdAt: new Date("2027-01-01T00:00Z"),
          });
        }
        expect(await ensureWorkspaceForUser(f.both, f.db)).toMatchObject({ workspaceId: low! });
      }
    } finally {
      await f.pool.end();
    }
  });

  test("the demo seed stops for someone who has been deactivated", async () => {
    const f = await fixture();
    try {
      const seed = async () => {
        const run = Bun.spawn(["bun", "run", "scripts-dev/seed-demo.ts"], {
          env: { ...process.env, SEED_EMAIL: "member@example.test", DISABLE_JOBS: "1" },
          stdout: "ignore", stderr: "ignore",
        });
        return { code: await run.exited, eventTypes: (await f.db.select().from(schema.eventTypes)).length };
      };
      await setStatus(f, f.member, f.first, "inactive");
      expect(await seed()).toEqual({ code: 1, eventTypes: 0 });
      await setStatus(f, f.member, f.first, "active");
      expect(await seed()).toEqual({ code: 0, eventTypes: 1 });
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

  test("reactivation ends anything left from before it", async () => {
    const f = await fixture();
    try {
      const leaveBehind = async () => {
        await f.db.update(schema.workspaceMembers).set({ status: "inactive" })
          .where(eq(schema.workspaceMembers.userId, f.member));
        const session = await signIn(f, f.member);
        await f.db.insert(schema.apiTokens).values({
          userId: f.member, name: "old", prefix: "calpaca_old", tokenHash: crypto.randomUUID(),
        });
        return session;
      };
      const waysBack = [
        () => setStatus(f, f.member, f.first, "active"),
        () => createUserInvitation(
          f.owner, "member@example.test", "member", new Date(Date.now() + 60_000), f.first, f.db,
        ),
      ];
      for (const bringBack of waysBack) {
        const old = await leaveBehind();
        expect(typeof await bringBack()).toBe("object");
        expect(await credentials(f, f.member)).toEqual({ sessions: 0, tokens: 0 });
        expect((await open(old)).status).toBe(401);
        const fresh = await signIn(f, f.member);
        expect((await open(fresh)).status).toBe(200);

        // Saying "active" again to someone who already is changes nothing.
        await bringBack();
        expect((await open(fresh)).status).toBe(200);
      }

      // Their sessions open the first workspace, so the second leaves them be.
      await setStatus(f, f.both, f.second, "inactive");
      const session = await signIn(f, f.both);
      await setStatus(f, f.both, f.second, "active");
      expect((await open(session)).status).toBe(200);
    } finally {
      await f.pool.end();
    }
  });

  const slotAt = (hour: number) => ({
    start: Temporal.Instant.from(`2027-05-03T${hour}:00Z`),
    end: Temporal.Instant.from(`2027-05-03T${hour}:30Z`),
  });
  async function meeting(f: Fixture) {
    const [eventType] = await f.db.insert(schema.eventTypes).values({
      workspaceId: f.first, ownerUserId: f.owner, slug: "intro", title: "Intro", durationMinutes: 30,
    }).returning();
    await f.db.insert(schema.eventTypeHosts).values({ eventTypeId: eventType!.id, userId: f.member });
    const hold = async (hour: number) => {
      const held = await createHold(
        eventType!.id, [f.member], slotAt(hour), Temporal.Duration.from({ minutes: 10 }), f.db,
      );
      if (!held.ok) throw new Error("hold refused");
      return held.value.map((row) => row.id);
    };
    const confirm = (holdIds: string[], db: Db = f.db) => confirmHold(
      holdIds, { email: "invitee@example.test", name: "Invitee", timezone: "UTC" }, db,
    );
    return { hold, confirm };
  }

  test("what starts during a deactivation waits for it and is refused", async () => {
    const f = await fixture();
    try {
      const { hold, confirm } = await meeting(f);
      const booked = await confirm(await hold(10));
      if (!booked.ok) throw new Error("booking refused");
      const [newBooking, move] = [await hold(12), await hold(14)];
      const attempts = [
        { run: () => createApiToken(f.member, f.first, "late", null, f.db), refused: "inactive" },
        { run: () => confirm(newBooking), refused: { ok: false, error: { kind: "not_active" } } },
        {
          run: () => confirmReschedule(booked.value.bookingId, move, f.db),
          refused: { ok: false, error: { kind: "not_active" } },
        },
      ];
      for (const { run, refused } of attempts) {
        const [, late] = await overlap(
          f.db,
          (tx) => updateManagedUser(f.owner, f.member, { status: "inactive" }, f.first, tx),
          run as () => Promise<unknown>,
        );
        expect(late).toEqual(refused);
        await setStatus(f, f.member, f.first, "active");
      }
      expect(await credentials(f, f.member)).toEqual({ sessions: 0, tokens: 0 });
      const saved = await f.db.select().from(schema.bookings);
      expect(saved.map((row) => row.startsAt.toISOString())).toEqual(["2027-05-03T10:00:00.000Z"]);
    } finally {
      await f.pool.end();
    }
  });

  test("a deactivation waits for what is already under way", async () => {
    const f = await fixture();
    try {
      const { hold, confirm } = await meeting(f);
      const deactivate = () => setStatus(f, f.member, f.first, "inactive");
      const [token] = await overlap(
        f.db, (tx) => createApiToken(f.member, f.first, "early", null, tx), deactivate,
      );
      expect(token).not.toBe("inactive");
      expect(await credentials(f, f.member)).toEqual({ sessions: 0, tokens: 0 });

      await setStatus(f, f.member, f.first, "active");
      const holdIds = await hold(10);
      const [booked, after] = await overlap(f.db, (tx) => confirm(holdIds, tx), deactivate);
      expect(booked.ok).toBe(true);
      expect(after).toMatchObject({ status: "inactive" });
    } finally {
      await f.pool.end();
    }
  });

  test("a deactivation lets a booking under way save rows about the same person", async () => {
    const f = await fixture();
    try {
      const { hold, confirm } = await meeting(f);
      const holdIds = await hold(10);
      const [booked, after, waited] = await overlap(
        f.db,
        (tx) => confirm(holdIds, tx),
        () => setStatus(f, f.member, f.first, "inactive"),
        (tx) => tx.insert(schema.calendarConnections)
          .values({ userId: f.member, externalCalendarId: "primary" }),
      );
      expect(booked.ok).toBe(true);
      expect(after).toMatchObject({ status: "inactive" });
      expect(waited).toBe(true);
    } finally {
      await f.pool.end();
    }
  });

  // Being active again in the older workspace changes which one tokens open.
  const waysBack = {
    "a status change": (f: Fixture, db: Db) =>
      updateManagedUser(f.owner, f.both, { status: "active" }, f.first, db),
    "an invitation": (f: Fixture, db: Db) => createUserInvitation(
      f.owner, "both@example.test", "member", new Date(Date.now() + 60_000), f.first, db,
    ),
  };
  for (const [way, bringBack] of Object.entries(waysBack)) {
    for (const first of ["reactivation", "token"] as const) {
      test(`a token opens only the workspace it was made in: ${way}, ${first} first`, async () => {
        const f = await fixture();
        try {
          await setStatus(f, f.both, f.first, "inactive");
          const create = (db: Db) => createApiToken(f.both, f.second, "newer", null, db);
          const before = await create(f.db);
          if (typeof before === "string") throw new Error("token refused");
          expect(await open({ authorization: `Bearer ${before.token}` }))
            .toEqual({ status: 200, body: { workspaceId: f.second } });

          const [early, late, waited] = first === "reactivation"
            ? await overlap<unknown, unknown>(f.db, (tx) => bringBack(f, tx), () => create(f.db))
            : await overlap<unknown, unknown>(f.db, create, () => bringBack(f, f.db));
          const [created, reactivated] = first === "reactivation" ? [late, early] : [early, late];
          expect(typeof reactivated).toBe("object");
          if (first === "reactivation") expect(created).toBe("workspace_changed");
          else expect(created).toMatchObject({ record: { name: "newer" } });
          expect(await credentials(f, f.both)).toEqual({ sessions: 0, tokens: 0 });
          expect(waited).toBe(true);
        } finally {
          await f.pool.end();
        }
      });
    }
  }
});
