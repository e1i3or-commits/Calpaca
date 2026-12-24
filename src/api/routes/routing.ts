import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import { requireSession, type AuthEnv } from "../../auth/session";
import { evaluateRouting, validateAnswers, type Condition } from "@calpaca/core";
import { defaultTheme, resolveTheme } from "../../core/theming/themes";
import { privateThemeNames, themeNameSchema } from "../private-themes";
import {
  createRoutingForm,
  deleteRoutingForm,
  getEventTypeSlugById,
  getRoutingFormBySlug,
  listRoutingFormsForUser,
  updateRoutingForm,
  type RoutingFormInput,
  type RoutingFormRecord,
} from "../../db/routing-repo";
import { isTeamMember, isWorkspaceTeam } from "../../db/admin-repo";
import { publicWorkspaceId } from "../public-workspace";

/** Routing forms: a public form whose answers pick the event type (and
 * optionally the host) via the rules AST in packages/core/src/routing. Public surface
 * exposes fields only — rules stay private to the form's owners. */
export interface RoutingDeps {
  readonly requireAuth: MiddlewareHandler<AuthEnv>;
  readonly getRoutingFormBySlug: (slug: string, workspaceId?: string) => Promise<RoutingFormRecord | null>;
  readonly resolveWorkspaceId?: (
    context: Parameters<typeof publicWorkspaceId>[0],
    workspaceSlug?: string,
  ) => Promise<string | undefined>;
  readonly getEventTypeSlugById: (id: string) => Promise<string | null>;
  readonly listRoutingFormsForUser: (userId: string, workspaceId?: string) => Promise<RoutingFormRecord[]>;
  readonly createRoutingForm: (
    ownerUserId: string,
    input: RoutingFormInput,
    workspaceId?: string,
  ) => Promise<RoutingFormRecord | "slug_taken">;
  readonly updateRoutingForm: (
    id: string,
    userId: string,
    input: RoutingFormInput,
    workspaceId?: string,
  ) => Promise<RoutingFormRecord | null | "slug_taken">;
  readonly deleteRoutingForm: (id: string, userId: string, workspaceId?: string) => Promise<"deleted" | "not_found">;
  /** Only for a team of the given workspace. */
  readonly isTeamMember: (teamId: string, userId: string, workspaceId?: string) => Promise<boolean>;
}

const defaultDeps: RoutingDeps = {
  requireAuth: requireSession,
  getRoutingFormBySlug: (slug, workspaceId) =>
    getRoutingFormBySlug(slug, undefined, workspaceId),
  resolveWorkspaceId: publicWorkspaceId,
  getEventTypeSlugById: (id) => getEventTypeSlugById(id),
  listRoutingFormsForUser: (userId, workspaceId) =>
    listRoutingFormsForUser(userId, undefined, workspaceId),
  createRoutingForm: (ownerUserId, input, workspaceId) =>
    createRoutingForm(ownerUserId, input, undefined, workspaceId),
  updateRoutingForm: (id, userId, input, workspaceId) =>
    updateRoutingForm(id, userId, input, undefined, workspaceId),
  deleteRoutingForm: (id, userId, workspaceId) =>
    deleteRoutingForm(id, userId, undefined, workspaceId),
  isTeamMember: async (teamId, userId, workspaceId) =>
    await isWorkspaceTeam(teamId, workspaceId) && isTeamMember(teamId, userId),
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const conditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("always") }),
    z.object({ kind: z.literal("eq"), field: z.string().min(1), value: z.string() }),
    z.object({ kind: z.literal("ne"), field: z.string().min(1), value: z.string() }),
    z.object({ kind: z.literal("contains"), field: z.string().min(1), value: z.string().min(1) }),
    z.object({ kind: z.literal("in"), field: z.string().min(1), values: z.array(z.string()).min(1) }),
    z.object({ kind: z.literal("and"), all: z.array(conditionSchema).max(20) }),
    z.object({ kind: z.literal("or"), any: z.array(conditionSchema).max(20) }),
    z.object({ kind: z.literal("not"), not: conditionSchema }),
  ]),
);

const fieldSchema = z
  .object({
    key: z.string().min(1).max(60).regex(/^[a-z0-9_]+$/, "snake_case keys"),
    label: z.string().min(1).max(200),
    type: z.enum(["text", "email", "select", "multiselect"]),
    required: z.boolean(),
    options: z.array(z.string().min(1).max(100)).max(50).optional(),
  })
  .refine((f) => !["select", "multiselect"].includes(f.type) || (f.options?.length ?? 0) > 0, {
    message: "select fields need options",
  });

const ruleSchema = z
  .object({
    priority: z.number().int().min(0).max(1000),
    condition: conditionSchema,
    targetEventTypeId: z.string().uuid().nullable(),
    targetHostUserId: z.string().uuid().nullable(),
  })
  .refine((r) => r.targetEventTypeId !== null || r.targetHostUserId !== null, {
    message: "a rule needs a target",
  });

const formBodySchema = z
  .object({
    slug: z.string().min(1).max(80).regex(SLUG_RE, "kebab-case only"),
    teamId: z.string().uuid().nullable(),
    // presentation. Defaulted rather than required so a body written against
    // the pre-theme contract still validates.
    title: z.string().trim().min(1).max(200).nullable().default(null),
    description: z.string().trim().min(1).max(2000).nullable().default(null),
    theme: themeNameSchema.default(defaultTheme),
    fields: z.array(fieldSchema).min(1).max(20),
    rules: z.array(ruleSchema).max(50),
  })
  .refine((f) => new Set(f.fields.map((x) => x.key)).size === f.fields.length, {
    message: "field keys must be unique",
  });

const answersSchema = z.record(z.string(), z.union([z.string().max(1000), z.array(z.string().max(200)).max(50)]));

const evaluateBodySchema = z.object({
  slug: z.string().min(1),
  workspaceSlug: z.string().min(1).optional(),
  answers: answersSchema,
});

export function createRoutingRoutes(deps: RoutingDeps = defaultDeps): Hono<AuthEnv> {
  const router = new Hono<AuthEnv>();

  router.use("/api/me/routing-forms", deps.requireAuth);
  router.use("/api/me/routing-forms/*", deps.requireAuth);

  // ---- public ----

  router.get("/routing/:slug", async (c) => {
    const workspaceId = deps.resolveWorkspaceId
      ? await deps.resolveWorkspaceId(c, c.req.query("workspaceSlug"))
      : undefined;
    if (process.env.CALPACA_DEPLOYMENT_MODE === "hosted" && !workspaceId) {
      return c.json({ error: "form_not_found" }, 404);
    }
    const form = await deps.getRoutingFormBySlug(c.req.param("slug"), workspaceId);
    if (!form) return c.json({ error: "form_not_found" }, 404);
    // rules are private: only the shape the invitee needs to fill in, plus
    // the presentation the page renders itself with
    return c.json({
      slug: form.slug,
      title: form.title,
      description: form.description,
      theme: resolveTheme(form.theme, privateThemeNames()),
      fields: form.fields,
    });
  });

  router.post("/routing/evaluate", async (c) => {
    const parsed = evaluateBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);

    const workspaceId = deps.resolveWorkspaceId
      ? await deps.resolveWorkspaceId(c, parsed.data.workspaceSlug)
      : undefined;
    if (process.env.CALPACA_DEPLOYMENT_MODE === "hosted" && !workspaceId) {
      return c.json({ error: "form_not_found" }, 404);
    }
    const form = await deps.getRoutingFormBySlug(parsed.data.slug, workspaceId);
    if (!form) return c.json({ error: "form_not_found" }, 404);

    const validated = validateAnswers(form.fields, parsed.data.answers);
    if (!validated.ok) return c.json({ error: "invalid_answers", issues: validated.error }, 400);

    const match = evaluateRouting(form.rules, validated.value);
    if (!match) return c.json({ matched: false });

    const eventTypeSlug = match.targetEventTypeId
      ? await deps.getEventTypeSlugById(match.targetEventTypeId)
      : null;
    return c.json({
      matched: true,
      eventTypeSlug,
      hostUserId: match.targetHostUserId,
      answers: validated.value, // normalized; carried to the booking
    });
  });

  // ---- admin ----

  router.get("/api/me/routing-forms", async (c) => {
    const user = c.get("user");
    return c.json({
      forms: await deps.listRoutingFormsForUser(user.id, user.workspaceId),
    });
  });

  router.post("/api/me/routing-forms", async (c) => {
    const parsed = formBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    if (parsed.data.teamId && !(await deps.isTeamMember(parsed.data.teamId, user.id, user.workspaceId))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    const result = await deps.createRoutingForm(user.id, parsed.data, user.workspaceId);
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    return c.json(result, 201);
  });

  router.put("/api/me/routing-forms/:id", async (c) => {
    const parsed = formBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues }, 400);
    const user = c.get("user");
    if (parsed.data.teamId && !(await deps.isTeamMember(parsed.data.teamId, user.id, user.workspaceId))) {
      return c.json({ error: "team_not_found" }, 404);
    }
    const result = await deps.updateRoutingForm(
      c.req.param("id"),
      user.id,
      parsed.data,
      user.workspaceId,
    );
    if (result === null) return c.json({ error: "form_not_found" }, 404);
    if (result === "slug_taken") return c.json({ error: "slug_taken" }, 409);
    return c.json(result);
  });

  router.delete("/api/me/routing-forms/:id", async (c) => {
    const user = c.get("user");
    const result = await deps.deleteRoutingForm(
      c.req.param("id"),
      user.id,
      user.workspaceId,
    );
    if (result === "not_found") return c.json({ error: "form_not_found" }, 404);
    return c.json({ ok: true });
  });

  return router;
}

export const routingRoutes = createRoutingRoutes();
