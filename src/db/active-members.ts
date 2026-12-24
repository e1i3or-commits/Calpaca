import { and, eq, inArray } from "drizzle-orm";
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
  const rows = await executor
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
    ));
  return new Set(rows.map((row) => row.userId));
}
