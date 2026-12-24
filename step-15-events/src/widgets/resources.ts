import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_BUNDLES, type WidgetName } from "./bundles.generated";

/**
 * The ui:// address of a widget, for a tool's _meta.ui.resourceUri.
 *
 * The address carries a short hash of the widget's HTML, so each new build
 * gets a new address and hosts that keep widget HTML for a long time (Claude
 * Desktop does) fetch the new version instead of showing the old one.
 */
export function widgetUri(name: WidgetName): string {
  return `ui://stockroom/${name}-${WIDGET_BUNDLES[name].hash}.html`;
}

/** What each widget is called in resources/list, and what it shows. */
const TITLES: Record<WidgetName, string> = {
  "orders-table": "Orders table",
  "sales-chart": "Sales chart",
  "order-form": "New order form",
  "task-status": "Sales report status",
};

const DESCRIPTIONS: Record<WidgetName, string> = {
  "orders-table": "A table of individual orders (number, date, customer, totals) with a Show more button. Shown by list_orders.",
  "sales-chart": "A bar chart of revenue by month, product or customer, with totals. Shown by get_sales_summary.",
  "order-form": "A form to pick a customer and products, see the total and create an order. Shown by open_order_form.",
  "task-status": "A sales report's progress while it is built, then the finished report: totals, sales by month, top products and customers. Shown by generate_sales_report and get_report_status.",
};

/**
 * Registers every built widget as an MCP Apps resource.
 *
 * The HTML is the same for every company and holds no data: a widget gets
 * its data only from the tool result the host passes in, or from tools it
 * calls back, which run with the user's own token and tenant checks.
 *
 * registerAppResource (from the standard ext-apps package) sets the
 * text/html;profile=mcp-app type, which tells the host to render the HTML in
 * a sandboxed iframe instead of showing it as text. The widgets load nothing
 * from other addresses (scripts/build-widgets.ts checks), so they need no
 * extra security-policy domains.
 */
export function registerWidgetResources(server: McpServer): void {
  for (const name of Object.keys(WIDGET_BUNDLES) as WidgetName[]) {
    const uri = widgetUri(name);
    registerAppResource(
      server,
      TITLES[name],
      uri,
      { description: DESCRIPTIONS[name] },
      async () => ({
        contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_BUNDLES[name].html }],
      }),
    );
  }
}
