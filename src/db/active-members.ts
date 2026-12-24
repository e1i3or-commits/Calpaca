import { and, asc, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { getDb } from "./client";
import * as schema from "./schema";
import { eventTypes, users, workspaceMembers } from "./schema";

type Db = NodePgDatabase<typeof schema>;

/** A workspace, or the workspace that owns an event type. */
export type MemberScope = { readonly workspaceId: string } | { readonly eventTypeId: string };

/**
 * Which of `userIds` are active members of the workspace. Only these people may
 * host its event types, cover for its hosts, or have a booking written to their
 * calendar.
 */
export async function activeMemberIds(
  scope: MemberScope,
  userIds: readonly string[],
  executor: Db = getDb(),
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  return new Set((await activeMembers(scope, userIds, executor)).map((row) => row.userId));
}

/**
 * The same answer, held until the transaction ends: deactivating one of these
 * people waits for it, and it waits for a deactivation already under way. The
 * two can't end up waiting on each other: a deactivation takes lockUser, then
 * the membership, then that person's sessions and tokens, and nothing holding
 * this lock waits for any of those.
 */
export async function lockActiveMemberIds(
  scope: MemberScope,
  userIds: readonly string[],
  tx: Db,
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await activeMembers(scope, userIds, tx)
    .for("share", { of: workspaceMembers });
  return new Set(rows.map((row) => row.userId));
}

/**
 * Makes changes to one person's memberships and API tokens happen one at a time,
 * across every workspace they belong to. Take it before any membership lock.
 * Saving a row that refers to the person doesn't wait for this lock, so a
 * booking that already holds their membership can finish.
 */
export async function lockUser(userId: string, tx: Db): Promise<void> {
  await tx.select({ id: users.id }).from(users)
    .where(eq(users.id, userId)).for("no key update");
}

function activeMembers(
  scope: MemberScope,
  userIds: readonly string[],
  executor: Db,
) {
  return executor
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .innerJoin(users, eq(users.id, workspaceMembers.userId))
    .where(and(
      "workspaceId" in scope
        ? eq(workspaceMembers.workspaceId, scope.workspaceId)
        : inArray(
            workspaceMembers.workspaceId,
            executor.select({ id: eventTypes.workspaceId }).from(eventTypes)
              .where(eq(eventTypes.id, scope.eventTypeId)),
          ),
      inArray(workspaceMembers.userId, [...userIds]),
      eq(workspaceMembers.status, "active"),
      eq(users.status, "active"),
    ))
    .orderBy(asc(workspaceMembers.userId));
}
