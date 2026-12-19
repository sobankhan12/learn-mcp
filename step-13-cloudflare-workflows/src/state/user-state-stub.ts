import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { ObjectOwner, UserState } from "./user-state";

/**
 * The signed-in user's UserState object, and the owner to pass to its methods.
 *
 *   const { stub, owner } = userState(getTenant(ctx));
 *   await stub.owner(owner);
 *
 * The name is tenantObjectName(tenant) -> "org:<orgId>:user:<userId>", built
 * only from the tenant context, which step 7's tenant module resolved from the
 * verified access token and re-checked against the database on this request.
 * It never takes a company or user ID from tool input: a Durable Object has no
 * row-level security, so whoever chooses the name chooses whose data is read.
 *
 * The company is part of the name because one person can belong to several
 * companies with the same user ID. Their draft and rate limit in company A
 * must never be the ones they see in company B, so each company gets its own object.
 */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">): {
  stub: DurableObjectStub<UserState>;
  owner: ObjectOwner;
} {
  // The binding names its Worker as a string ("learn-mcp-step-13"), so the
  // generated types can't see which class it serves. Naming the class here
  // gives the stub UserState's typed RPC methods.
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  const stub = namespace.getByName(tenantObjectName(tenant));
  return { stub, owner: { orgId: tenant.orgId, userId: tenant.userId } };
}
