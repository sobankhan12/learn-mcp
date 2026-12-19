import { z } from "zod";
import { idSchema, type TenantContext } from "./context";

/**
 * Names for everything that is stored or sent outside Postgres, built from the
 * tenant context and never from tool input (book lesson 18.12). Row-level
 * security only guards rows; a KV key, a Durable Object name or a queue
 * message has no policy, so the company has to be part of its name.
 */

/**
 * One part of a key. Like IDs, a part may not contain ":", so a part can never
 * pretend to be the end of the company prefix ("x:org:other") and reach into
 * another company's keys.
 */
const keyPartSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,200}$/, 'Key parts use letters, digits, "_", "." and "-", and never ":".');

/**
 * A Workers KV key (or cache key) inside the caller's company:
 *
 *   tenantKey(tenant, "settings")            -> "org:<orgId>:settings"
 *   tenantKey(tenant, "report", "2026-12")   -> "org:<orgId>:report:2026-12"
 *
 * Throws on an empty or unsafe part: a key bug must fail loudly, not land in a
 * shared or another company's key.
 */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
  const orgId = idSchema.parse(tenant.orgId);
  for (const part of parts) {
    const checked = keyPartSchema.safeParse(part);
    if (!checked.success) throw new Error(`Unsafe key part ${JSON.stringify(part)}: ${checked.error.issues[0]?.message}`);
  }
  return ["org", orgId, ...parts].join(":");
}

/**
 * The name of a Durable Object (step 11) for this tenant:
 *
 *   tenantObjectName(tenant)                       -> "org:<orgId>:user:<userId>"  (per-user state)
 *   tenantObjectName(tenant, { scope: "company" }) -> "org:<orgId>"                (company-wide state)
 *
 * Use it with idFromName(). The name comes from the verified company and user,
 * so one user's drafts or rate limits can never be another's.
 */
export function tenantObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  options: { scope?: "user" | "company" } = {},
): string {
  const orgId = idSchema.parse(tenant.orgId);
  if (options.scope === "company") return `org:${orgId}`;
  return `org:${orgId}:user:${idSchema.parse(tenant.userId)}`;
}

/**
 * What every piece of background work carries (queue messages, Workflow
 * params, Tasks and Events, steps 12 to 15): whose work it is, and which
 * request started it. The handler that runs it later must check it with
 * tenantEnvelopeSchema and re-check membership and role in the database before
 * any write, because the person may have been removed or demoted since.
 *
 * No role is carried: a role captured now could be stale when the work runs.
 */
export const tenantEnvelopeSchema = z.strictObject({
  orgId: idSchema,
  userId: idSchema,
  requestId: z.uuid(),
});

export type TenantEnvelope = z.infer<typeof tenantEnvelopeSchema>;

/** The envelope for work started by this request. */
export function tenantEnvelope(tenant: TenantContext): TenantEnvelope {
  return tenantEnvelopeSchema.parse({ orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
}
