import { randomBytes } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type WorkspacePlan } from "../core/workspace/entitlements";
import { resolveWorkspacePlan } from "../core/workspace/plan";
import { generatedWorkspaceSlug } from "../core/workspace/slug";
import { getDb } from "./client";
import * as schema from "./schema";
import {
  users,
  workspaceDomains,
  workspaceMembers,
  workspaces,
} from "./schema";

type Db = NodePgDatabase<typeof schema>;
const DEFAULT_WORKSPACE_SLUG = "default";

function installationPlan(): WorkspacePlan {
  return process.env.CALPACA_DEPLOYMENT_MODE === "hosted" ? "free" : "self_hosted";
}

export interface WorkspaceAccess {
  readonly workspaceId: string;
  readonly role: "owner" | "admin" | "member";
}

/** The workspace a person's sessions and API tokens open: the oldest one they
 * are an active member of. */
export async function findActiveWorkspace(
  userId: string,
  executor: Db = getDb(),
): Promise<WorkspaceAccess | null> {
  const [membership] = await executor
    .select({
      workspaceId: workspaceMembers.workspaceId,
      role: workspaceMembers.role,
    })
    .from(workspaceMembers)
    .where(and(
      eq(workspaceMembers.userId, userId),
      eq(workspaceMembers.status, "active"),
    ))
    .orderBy(asc(workspaceMembers.createdAt), asc(workspaceMembers.workspaceId))
    .limit(1);
  return membership ?? null;
}

/**
 * Resolves the workspace a signed-in person works in, creating one on their
 * first visit. "inactive" means they have been deactivated everywhere they
 * belonged: callers must refuse them, and nothing is created, because a new
 * membership would undo the deactivation.
 */
export async function ensureWorkspaceForUser(
  userId: string,
  executor: Db = getDb(),
): Promise<WorkspaceAccess | "inactive"> {
  return executor.transaction(async (tx) => {
    const active = await findActiveWorkspace(userId, tx);
    if (active) return active;
    const [former] = await tx
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, userId))
      .limit(1);
    if (former) return "inactive";

    const [user] = await tx
      .select({ role: users.appRole, name: users.name, email: users.email })
      .from(users)
      .where(eq(users.id, userId));
    const hosted = installationPlan() === "free";
    let [workspace] = hosted
      ? []
      : await tx
          .select()
          .from(workspaces)
          .where(eq(workspaces.slug, DEFAULT_WORKSPACE_SLUG))
          .limit(1);
    if (!workspace) {
      [workspace] = await tx
        .insert(workspaces)
        .values({
          name: hosted
            ? `${user?.name ?? "My"} workspace`
            : process.env.CALPACA_WORKSPACE_NAME ?? "Calpaca",
          slug: hosted
            ? generatedWorkspaceSlug(crypto.randomUUID())
            : DEFAULT_WORKSPACE_SLUG,
          plan: installationPlan(),
        })
        .onConflictDoNothing()
        .returning();
      if (!workspace && !hosted) {
        [workspace] = await tx
          .select()
          .from(workspaces)
          .where(eq(workspaces.slug, DEFAULT_WORKSPACE_SLUG))
          .limit(1);
      }
    }
    if (!workspace) throw new Error("default workspace could not be created");
    const role = hosted ? "owner" : user?.role ?? "member";
    await tx.insert(workspaceMembers).values({
      workspaceId: workspace.id,
      userId,
      role,
    }).onConflictDoNothing();
    if (hosted && role === "owner" && user?.email) {
      // Inside this transaction on purpose: a crash between creating the
      // workspace and applying the promised trial would leave a beta tester
      // quietly on free, with the grant already looking spent.
      const { claimPlanGrant } = await import("./plan-grant-repo");
      await claimPlanGrant(
        { userId, email: user.email, workspaceId: workspace.id },
        undefined,
        tx,
      );
    }
    if (!hosted) {
      await tx
        .update(schema.userInvitations)
        .set({ workspaceId: workspace.id })
        .where(and(
          eq(schema.userInvitations.invitedByUserId, userId),
          eq(schema.userInvitations.status, "pending"),
          sql`${schema.userInvitations.workspaceId} is null`,
        ));
      await tx
        .update(schema.teams)
        .set({ workspaceId: workspace.id })
        .where(sql`${schema.teams.workspaceId} is null`);
    }
    return { workspaceId: workspace.id, role };
  });
}

export async function getWorkspaceContext(
  workspaceId: string,
  userId: string,
  executor: Db = getDb(),
) {
  const [row] = await executor
    .select({
      id: workspaces.id,
      name: workspaces.name,
      slug: workspaces.slug,
      plan: workspaces.plan,
      planExpiresAt: workspaces.planExpiresAt,
      role: workspaceMembers.role,
    })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
    .where(and(
      eq(workspaceMembers.workspaceId, workspaceId),
      eq(workspaceMembers.userId, userId),
    ));
  if (!row) return null;
  // Resolved on read rather than swept by a job: a lapsed trial must stop
  // granting paid capabilities the moment it lapses, with no dependency on a
  // scheduled downgrade having run.
  const resolved = resolveWorkspacePlan({
    plan: row.plan,
    planExpiresAt: row.planExpiresAt?.toISOString() ?? null,
  });
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    role: row.role,
    plan: resolved.plan,
    grantedPlan: resolved.grantedPlan,
    trial: resolved.trial,
    entitlements: resolved.entitlements,
  };
}

export async function getPublicWorkspaceEntitlements(
  workspaceId: string,
  executor: Db = getDb(),
) {
  const [row] = await executor
    .select({ plan: workspaces.plan, planExpiresAt: workspaces.planExpiresAt })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));
  return row
    ? resolveWorkspacePlan({
        plan: row.plan,
        planExpiresAt: row.planExpiresAt?.toISOString() ?? null,
      }).entitlements
    : null;
}

export async function listWorkspaceDomains(workspaceId: string, executor: Db = getDb()) {
  return executor
    .select({
      id: workspaceDomains.id,
      hostname: workspaceDomains.hostname,
      status: workspaceDomains.status,
      isPrimary: workspaceDomains.isPrimary,
      createdAt: workspaceDomains.createdAt,
    })
    .from(workspaceDomains)
    .where(eq(workspaceDomains.workspaceId, workspaceId))
    .orderBy(asc(workspaceDomains.hostname));
}

export async function updateWorkspaceName(
  workspaceId: string,
  name: string,
  executor: Db = getDb(),
) {
  const [row] = await executor
    .update(workspaces)
    .set({ name, updatedAt: new Date() })
    .where(eq(workspaces.id, workspaceId))
    .returning({ id: workspaces.id, name: workspaces.name });
  return row ?? null;
}

export async function workspaceSlugTaken(slug: string, executor: Db = getDb()) {
  const [row] = await executor
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, slug))
    .limit(1);
  return row !== undefined;
}

/** Claims the public slug. Returns "slug_taken" on the unique-index violation
 * rather than pre-checking: two hosts claiming the same slug at once is exactly
 * the race a pre-check loses, and the index is the real arbiter. */
export async function updateWorkspaceSlug(
  workspaceId: string,
  slug: string,
  executor: Db = getDb(),
): Promise<{ id: string; name: string; slug: string } | "slug_taken" | null> {
  try {
    const [row] = await executor
      .update(workspaces)
      .set({ slug, updatedAt: new Date() })
      .where(eq(workspaces.id, workspaceId))
      .returning({ id: workspaces.id, name: workspaces.name, slug: workspaces.slug });
    return row ?? null;
  } catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "23505") {
      return "slug_taken";
    }
    throw cause;
  }
}

export async function addWorkspaceDomain(
  workspaceId: string,
  hostname: string,
  executor: Db = getDb(),
) {
  const verificationToken = `calpaca-domain-${randomBytes(18).toString("base64url")}`;
  const [row] = await executor
    .insert(workspaceDomains)
    .values({ workspaceId, hostname, verificationToken })
    .returning();
  return { ...row!, dnsRecord: { type: "TXT" as const, name: `_calpaca.${hostname}`, value: verificationToken } };
}

export async function removeWorkspaceDomain(
  workspaceId: string,
  id: string,
  executor: Db = getDb(),
) {
  const rows = await executor
    .delete(workspaceDomains)
    .where(and(
      eq(workspaceDomains.workspaceId, workspaceId),
      eq(workspaceDomains.id, id),
    ))
    .returning({ id: workspaceDomains.id });
  return rows.length > 0;
}

export async function getWorkspaceDomainForVerification(
  workspaceId: string,
  id: string,
  executor: Db = getDb(),
) {
  const [row] = await executor
    .select({
      id: workspaceDomains.id,
      hostname: workspaceDomains.hostname,
      status: workspaceDomains.status,
      verificationToken: workspaceDomains.verificationToken,
      isPrimary: workspaceDomains.isPrimary,
    })
    .from(workspaceDomains)
    .where(and(
      eq(workspaceDomains.workspaceId, workspaceId),
      eq(workspaceDomains.id, id),
    ));
  return row ?? null;
}

export async function markWorkspaceDomainVerified(
  workspaceId: string,
  id: string,
  executor: Db = getDb(),
) {
  return executor.transaction(async (tx) => {
    const [primary] = await tx
      .select({ id: workspaceDomains.id })
      .from(workspaceDomains)
      .where(and(
        eq(workspaceDomains.workspaceId, workspaceId),
        eq(workspaceDomains.isPrimary, true),
      ));
    const [row] = await tx
      .update(workspaceDomains)
      .set({ status: "verified", isPrimary: primary === undefined })
      .where(and(
        eq(workspaceDomains.workspaceId, workspaceId),
        eq(workspaceDomains.id, id),
      ))
      .returning({
        id: workspaceDomains.id,
        hostname: workspaceDomains.hostname,
        status: workspaceDomains.status,
        isPrimary: workspaceDomains.isPrimary,
      });
    return row ?? null;
  });
}

export async function resolveWorkspaceByHostname(hostname: string, executor: Db = getDb()) {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  const [row] = await executor
    .select({ workspaceId: workspaceDomains.workspaceId })
    .from(workspaceDomains)
    .where(and(
      eq(workspaceDomains.hostname, normalized),
      eq(workspaceDomains.status, "verified"),
    ));
  return row?.workspaceId ?? null;
}

export async function resolvePublicWorkspace(
  input: { hostname: string; workspaceSlug?: string },
  executor: Db = getDb(),
) {
  const hostname = input.hostname.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  const customDomainWorkspaceId = await resolveWorkspaceByHostname(hostname, executor);
  if (customDomainWorkspaceId) {
    const [workspace] = await executor
      .select({ id: workspaces.id, slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.id, customDomainWorkspaceId));
    return workspace ?? null;
  }

  if (input.workspaceSlug) {
    const [workspace] = await executor
      .select({ id: workspaces.id, slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.slug, input.workspaceSlug));
    return workspace ?? null;
  }

  if (process.env.CALPACA_DEPLOYMENT_MODE === "hosted") return null;
  const [workspace] = await executor
    .select({ id: workspaces.id, slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.slug, DEFAULT_WORKSPACE_SLUG));
  return workspace ?? null;
}
