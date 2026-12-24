import { McpServer } from "@modelcontextprotocol/server";
import { attachEvents } from "./events/extension";
import { attachSkills } from "./skills/extension";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompanyMembers } from "./tools/company-members";
import { registerCompanyPlaybook } from "./tools/company-playbook";
import { registerCompanySettings } from "./tools/company-settings";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftTools } from "./tools/draft-order";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerCancelSalesReport } from "./tools/cancel-sales-report";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerSalesReportTools } from "./tools/sales-report";
import { attachTasks } from "./tasks/extension";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerListOrders } from "./tools/list-orders";
import { registerOrderForm } from "./tools/order-form";
import { registerSearchTools } from "./tools/search";
import { registerWidgetResources } from "./widgets/resources";

/**
 * Builds a brand-new MCP server for a single request.
 *
 * createMcpHandler calls this on every request. Nothing created here outlives
 * the request, which is what keeps the server stateless. Business data lives
 * in Neon Postgres (src/db/client.ts) and auth data in D1; nothing is kept in
 * memory between requests.
 *
 * Every request has one tenant context { orgId, userId, role, tier, requestId },
 * resolved once from the verified token and the live membership row (see
 * src/auth/protect-mcp.ts and src/tenant/context.ts). Handlers read it with
 * getTenant(ctx), never from their arguments.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: "learn-mcp-step-15", version: "0.1.0" },
    {
      // Answers depend on the caller's company, so no shared cache may keep
      // a list result. This is also the SDK's default; we set it so the
      // intent is written down.
      cacheHints: { "resources/list": { ttlMs: 0, cacheScope: "private" } },
    },
  );

  // Sales tools over Neon. Each one runs only fixed SQL written in
  // src/sales/, scoped to the caller's company; the model never sends SQL.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);

  // Paged and summarized views of the same sales data, sized for the
  // model's context: a page of orders, or totals by month, product or customer.
  registerListOrders(server);
  registerGetSalesSummary(server);

  // The one tool that writes: a new order and its lines, in one transaction.
  registerCreateOrder(server);

  // Step 11: a draft order built over several messages, kept in the user's
  // UserState Durable Object, then saved with create_order's logic.
  registerDraftTools(server);

  // Step 12: a bulk import from CSV (admins only). The tool queues the orders
  // on the order-imports queue and returns at once; the queue consumer in
  // this same Worker saves them.
  registerBulkImportOrders(server);
  registerGetImportStatus(server);

  // Step 13: year-end sales reports. start_sales_report starts the
  // generate_sales_report Workflow (in this same Worker) and returns its run
  // ID at once; get_report_status follows it.
  registerSalesReportTools(server);

  // Step 14: the same report as an MCP task. generate_sales_report answers a
  // client that supports the Tasks extension with a task handle (the Workflow
  // instance ID), followed with tasks/get; other clients get a report_id, as
  // start_sales_report gives. The step 13 tools above stay as the fallback.
  registerGenerateSalesReport(server);
  registerCancelSalesReport(server);
  attachTasks(server);

  // Step 15: business events (a new order, a monthly target reached) that a
  // client can subscribe to with the Events extension (EVENTS.md). A client
  // without the extension reads the same events with list_recent_events.
  attachEvents(server);
  registerListRecentEvents(server);

  // Admin only: the role check is inside the tool, against the live role.
  registerListCompanyMembers(server);

  // Step 7: the user's companies (switching means reconnecting), the
  // company's settings (any member reads, admins change), and admin-only
  // invitations and removals. None takes a company or user ID as input.
  registerCompanyMembers(server);
  registerCompanySettings(server);

  // Step 8: search by meaning over the company's own policies and product
  // descriptions, citing every result or abstaining.
  registerSearchTools(server);
  // Admins only: add a policy, or replace it with a new version.
  registerAddPolicyDocument(server);

  // Step 9: the order form widget's tools. open_order_form shows the form
  // (saves nothing); the widget fills its pickers with get_order_form_options
  // and saves with create_order, both called back through the host.
  registerOrderForm(server);

  // Step 9: the MCP Apps widgets, served as ui:// resources. Tools point at
  // them with _meta.ui.resourceUri (see src/widgets/resources.ts).
  registerWidgetResources(server);

  // Step 10: Skills over MCP. Tools say what the model can do; a skill says
  // how to do a whole job with them (see src/skills/extension.ts). Every
  // company gets the shared skill, plus its own playbook if it has set one,
  // which its admins edit with update_company_playbook.
  attachSkills(server);
  registerCompanyPlaybook(server);

  return server;
}
