import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import {
  claimUserInvitation,
  createUserInvitation,
  revokeUserInvitation,
  type AppRole,
} from "../../src/db/user-management-repo";
import * as schema from "../../src/db/schema";

describe.skipIf(!process.env.TEST_DATABASE_URL)("workspace invitations", () => {
  async function fixture() {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: "drizzle" });
    await db.execute(
      sql`truncate table ${schema.users}, ${schema.workspaces} restart identity cascade`,
    );
    const [workspace] = await db.insert(schema.workspaces)
      .values({ name: "Home", slug: "home" }).returning();
    const [owner, admin, former] = await db.insert(schema.users).values(
      ["owner", "admin", "former"].map((name) => ({ name, email: `${name}@example.test` })),
    ).returning();
    await db.insert(schema.workspaceMembers).values([
      { workspaceId: workspace!.id, userId: owner!.id, role: "owner" },
      { workspaceId: workspace!.id, userId: admin!.id, role: "admin" },
      { workspaceId: workspace!.id, userId: former!.id, status: "inactive" },
    ]);
    const in7Days = new Date(Date.now() + 7 * 86_400_000);
    const invite = (actorId: string, name: string, role: AppRole, expiresAt = in7Days) =>
      createUserInvitation(actorId, `${name}@example.test`, role, expiresAt, workspace!.id, db);
    const membership = async (userId: string) => {
      const [row] = await db.select({
        role: schema.workspaceMembers.role, status: schema.workspaceMembers.status,
      }).from(schema.workspaceMembers).where(eq(schema.workspaceMembers.userId, userId));
      return row ? `${row.role} ${row.status}` : null;
    };
    const signUp = async (name: string) => {
      const [user] = await db.insert(schema.users)
        .values({ name, email: `${name}@example.test` }).returning();
      return user!.id;
    };
    return {
      pool, db, home: workspace!.id, invite, membership, signUp,
      owner: owner!.id, admin: admin!.id, former: former!.id,
    };
  }

  test("an invitation that is already pending changes nothing", async () => {
    const f = await fixture();
    try {
      await f.db.insert(schema.userInvitations).values({
        email: "former@example.test", token: "t", invitedByUserId: f.owner,
        workspaceId: f.home, expiresAt: new Date(Date.now() + 60_000),
      });
      expect(await f.invite(f.owner, "former", "admin")).toBe("already_pending");
      expect(await f.membership(f.former)).toBe("member inactive");
    } finally {
      await f.pool.end();
    }
  });

  test("inviting an owner follows the rules for changing an owner", async () => {
    const f = await fixture();
    try {
      for (const role of ["member", "admin"] as const) {
        expect(await f.invite(f.admin, "owner", role)).toBe("forbidden");
        expect(await f.invite(f.owner, "owner", role)).toBe("last_owner");
      }
      expect(await f.membership(f.owner)).toBe("owner active");

      // A former owner is still an owner to an admin.
      await f.db.update(schema.workspaceMembers).set({ role: "owner" })
        .where(eq(schema.workspaceMembers.userId, f.former));
      expect(await f.invite(f.admin, "former", "member")).toBe("forbidden");
      expect(await f.membership(f.former)).toBe("owner inactive");
      expect(await f.db.select().from(schema.userInvitations)).toHaveLength(0);

      expect(await f.invite(f.owner, "former", "member")).toMatchObject({ existingUser: true });
      expect(await f.membership(f.former)).toBe("member active");
      expect(await f.invite(f.admin, "former", "admin")).toMatchObject({ existingUser: true });
      expect(await f.membership(f.former)).toBe("admin active");
    } finally {
      await f.pool.end();
    }
  });

  test("a first sign-up joins through a valid invitation only", async () => {
    const f = await fixture();
    try {
      const join = async (name: string) => {
        const userId = await f.signUp(name);
        await claimUserInvitation(userId, `${name}@example.test`, f.db);
        return f.membership(userId);
      };
      await f.invite(f.owner, "valid", "admin");
      expect(await join("valid")).toBe("admin active");

      await f.invite(f.owner, "expired", "admin", new Date(Date.now() - 1000));
      expect(await join("expired")).toBeNull();

      const revoked = await f.invite(f.owner, "revoked", "admin");
      if (typeof revoked === "string") throw new Error(revoked);
      await revokeUserInvitation(f.owner, revoked.invitation.id, f.home, f.db);
      expect(await join("revoked")).toBeNull();
    } finally {
      await f.pool.end();
    }
  });

  test("an invitation being revoked during sign-up is not used", async () => {
    const f = await fixture();
    try {
      const created = await f.invite(f.owner, "late", "admin");
      if (typeof created === "string") throw new Error(created);
      const userId = await f.signUp("late");
      let claiming!: Promise<void>;
      await f.db.transaction(async (tx) => {
        await tx.update(schema.userInvitations).set({ status: "revoked" })
          .where(eq(schema.userInvitations.id, created.invitation.id));
        claiming = claimUserInvitation(userId, "late@example.test", f.db);
        for (let tries = 0; tries < 200; tries += 1) {
          const waiting = await f.db.execute(sql`
            select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`);
          if (waiting.rows.length > 0) break;
          await Bun.sleep(5);
        }
      });
      await claiming;
      expect(await f.membership(userId)).toBeNull();
    } finally {
      await f.pool.end();
    }
  });
});
