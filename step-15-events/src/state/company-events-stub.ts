import { env } from "cloudflare:workers";
import { tenantObjectName } from "../tenant/keys";
import type { CompanyEvents } from "./company-events";

/**
 * The company's CompanyEvents object, named "org:<orgId>" by the tenant
 * helper. The company always comes from a verified tenant or a checked queue
 * envelope, never from tool input: whoever chooses the name chooses whose
 * subscriptions are read. Each method also takes the company and checks it.
 */
export function companyEvents(tenant: { orgId: string; userId: string }): DurableObjectStub<CompanyEvents> {
  const namespace = env.COMPANY_EVENTS as unknown as DurableObjectNamespace<CompanyEvents>;
  return namespace.getByName(tenantObjectName(tenant, { scope: "company" }));
}
