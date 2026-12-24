import { randomBytes } from "node:crypto";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { getDb } from "./client";
import * as schema from "./schema";
import { bookings, eventTypes, timeSuggestions, webhookDeliveries, webhooks } from "./schema";
import { getMeetingPollWorkspaceId } from "./poll-repo";
import type { WebhookEventKind } from "../core/webhook/payload";

type Db = NodePgDatabase<typeof schema>;

export interface WebhookRow {
  readonly id: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly secret: string;
  readonly active: boolean;
}

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed";

export interface WebhookDeliveryRow {
  readonly id: string;
  readonly webhookId: string;
  readonly event: string;
  readonly status: WebhookDeliveryStatus;
  readonly attempts: number;
  readonly lastHttpStatus: number | null;
  readonly lastError: string | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

function toRow(row: typeof webhooks.$inferSelect): WebhookRow {
  return { id: row.id, url: row.url, events: row.events, secret: row.secret, active: row.active };
}

/** The subscriptions one workspace's events go to. The workspace is required, so
 * an event can only ever reach its own workspace. */
export async function listActiveWebhooks(
  workspaceId: string,
  executor: Db = getDb(),
): Promise<WebhookRow[]> {
  const rows = await executor.select().from(webhooks).where(
    and(eq(webhooks.active, true), eq(webhooks.workspaceId, workspaceId)),
  );
  return rows.map(toRow);
}

export async function listWebhooks(executor: Db = getDb(), workspaceId?: string): Promise<WebhookRow[]> {
  const rows = workspaceId
    ? await executor.select().from(webhooks).where(eq(webhooks.workspaceId, workspaceId))
    : await executor.select().from(webhooks);
  return rows.map(toRow);
}

export async function getWebhook(
  id: string,
  executor: Db = getDb(),
): Promise<(WebhookRow & { readonly workspaceId: string }) | null> {
  const [row] = await executor.select().from(webhooks).where(eq(webhooks.id, id));
  return row ? { ...toRow(row), workspaceId: row.workspaceId } : null;
}

/** The workspace of the booking, suggestion or poll a delivery body describes,
 * read from that record alone. Null when the record is gone. */
export async function getEventWorkspaceId(
  body: string,
  executor: Db = getDb(),
): Promise<string | null> {
  const { data } = JSON.parse(body) as {
    data?: { booking?: { id: string }; suggestion?: { id: string }; poll?: { publicId: string } };
  };
  if (data?.poll) return getMeetingPollWorkspaceId(data.poll.publicId, executor);
  const [row] = data?.booking
    ? await executor.select({ workspaceId: bookings.workspaceId }).from(bookings)
        .where(eq(bookings.id, data.booking.id))
    : data?.suggestion
      ? await executor.select({ workspaceId: eventTypes.workspaceId }).from(timeSuggestions)
          .innerJoin(eventTypes, eq(eventTypes.id, timeSuggestions.eventTypeId))
          .where(eq(timeSuggestions.id, data.suggestion.id))
      : [];
  return row?.workspaceId ?? null;
}

/** Secret is generated server-side and returned exactly once (on create);
 * list responses redact it. */
export async function createWebhook(
  input: { url: string; events: string[] },
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<WebhookRow> {
  const secret = `whsec_${randomBytes(24).toString("base64url")}`;
  const [row] = await executor
    .insert(webhooks)
    .values({
      ...(workspaceId ? { workspaceId } : {}),
      url: input.url,
      events: input.events,
      secret,
    })
    .returning();
  return toRow(row!);
}

export async function setWebhookActive(
  id: string,
  active: boolean,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<WebhookRow | null> {
  const [row] = await executor.update(webhooks).set({ active }).where(
    workspaceId
      ? and(eq(webhooks.id, id), eq(webhooks.workspaceId, workspaceId))
      : eq(webhooks.id, id),
  ).returning();
  return row ? toRow(row) : null;
}

export async function deleteWebhook(
  id: string,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<boolean> {
  const rows = await executor.delete(webhooks).where(
    workspaceId
      ? and(eq(webhooks.id, id), eq(webhooks.workspaceId, workspaceId))
      : eq(webhooks.id, id),
  ).returning({ id: webhooks.id });
  return rows.length > 0;
}

export async function createWebhookDelivery(
  input: { id: string; webhookId: string; event: WebhookEventKind },
  executor: Db = getDb(),
): Promise<void> {
  await executor.insert(webhookDeliveries).values(input);
}

/** Records how an attempt ended. A delivery that has succeeded stays delivered,
 * whatever happens to a later run of the same job. */
export async function recordWebhookDeliveryAttempt(
  id: string,
  outcome: {
    delivered: boolean;
    exhausted: boolean;
    httpStatus?: number;
    error?: string;
  },
  executor: Db = getDb(),
): Promise<void> {
  const completed = outcome.delivered || outcome.exhausted;
  await executor
    .update(webhookDeliveries)
    .set({
      attempts: sql`${webhookDeliveries.attempts} + 1`,
      status: outcome.delivered ? "delivered" : outcome.exhausted ? "failed" : "pending",
      lastHttpStatus: outcome.httpStatus ?? null,
      lastError: outcome.error ?? null,
      completedAt: completed ? new Date() : null,
    })
    .where(and(
      eq(webhookDeliveries.id, id),
      ...(outcome.delivered ? [] : [ne(webhookDeliveries.status, "delivered")]),
    ));
}

export async function listWebhookDeliveries(
  webhookId: string,
  limit: number,
  executor: Db = getDb(),
  workspaceId?: string,
): Promise<WebhookDeliveryRow[]> {
  const rows = await executor
    .select()
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(workspaceId
      ? and(
          eq(webhookDeliveries.webhookId, webhookId),
          eq(webhooks.workspaceId, workspaceId),
        )
      : eq(webhookDeliveries.webhookId, webhookId))
    .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
    .limit(limit);
  return rows.map((row) => row.webhook_deliveries) as WebhookDeliveryRow[];
}
