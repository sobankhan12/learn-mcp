import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { SalesSummary } from "../../src/widgets/payloads";
import { formatCount, formatDate, formatPkr, textOf } from "../shared/format";
import "../shared/theme.css";
import { type ToolResult, useStockroomApp } from "../shared/use-stockroom-app";
import "./sales-chart.css";

/**
 * SalesChart: draws a get_sales_summary result as a bar chart of revenue.
 *
 * Display only: it needs nothing from the user and calls no tool, so the
 * model carries on with the same answer in the text while the chart shows.
 * The chart is plain SVG written here (no chart library), which keeps the
 * widget small and every line readable.
 */

// The SVG is drawn on a 600-wide grid and scaled to the card's width.
const WIDTH = 600;
const LABEL_WIDTH = 170;
const VALUE_WIDTH = 120;
const ROW_HEIGHT = 28;
const BAR_HEIGHT = 16;

function summaryOf(result: ToolResult | null): SalesSummary | null {
  const summary = result?.structuredContent as Partial<SalesSummary> | undefined;
  if (!summary || !Array.isArray(summary.rows) || !summary.totals || !summary.group_by) return null;
  return summary as SalesSummary;
}

/** "2026-06" -> "Jun 2026"; anything else is shown as it is. */
function monthLabel(value: string): string {
  if (!/^\d{4}-\d{2}$/.test(value)) return value;
  return formatDate(`${value}-01`).replace(/^1 /, "");
}

/** Long names are cut in the chart; the full name is in the bar's tooltip. */
function shorten(text: string, max = 24): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

interface Bar {
  label: string;
  detail: string | null;
  revenue: number;
  share: number | null;
}

function barsOf(summary: SalesSummary): Bar[] {
  return summary.rows.map((row) => {
    const name = String(row[summary.group_by] ?? "none");
    // The second column: a product's category, or a customer's city.
    const detail = summary.group_by === "product" ? row.category : summary.group_by === "customer" ? row.city : null;
    return {
      label: summary.group_by === "month" ? monthLabel(name) : name,
      detail: typeof detail === "string" ? detail : null,
      revenue: typeof row.revenue === "number" ? row.revenue : 0,
      share: typeof row.percent_of_revenue === "number" ? row.percent_of_revenue : null,
    };
  });
}

function Chart({ bars }: { bars: Bar[] }) {
  const max = Math.max(...bars.map((b) => b.revenue), 1);
  const barSpace = WIDTH - LABEL_WIDTH - VALUE_WIDTH;
  const height = bars.length * ROW_HEIGHT;
  return (
    <svg viewBox={`0 0 ${WIDTH} ${height}`} role="img" aria-label="Revenue by group">
      <line className="axis" x1={LABEL_WIDTH} x2={LABEL_WIDTH} y1={0} y2={height} />
      {bars.map((bar, i) => {
        const y = i * ROW_HEIGHT;
        const width = Math.max((bar.revenue / max) * barSpace, bar.revenue > 0 ? 2 : 0);
        return (
          <g key={`${bar.label}-${i}`}>
            <title>
              {`${bar.label}${bar.detail ? ` (${bar.detail})` : ""}: ${formatPkr(bar.revenue)}${bar.share !== null ? `, ${bar.share}% of revenue` : ""}`}
            </title>
            <text className="label" x={LABEL_WIDTH - 8} y={y + ROW_HEIGHT / 2} textAnchor="end" dominantBaseline="middle">
              {shorten(bar.label)}
            </text>
            <rect className="bar" x={LABEL_WIDTH} y={y + (ROW_HEIGHT - BAR_HEIGHT) / 2} width={width} height={BAR_HEIGHT} rx={3} />
            <text className="value" x={LABEL_WIDTH + width + 6} y={y + ROW_HEIGHT / 2} dominantBaseline="middle">
              {formatPkr(bar.revenue)}
              {bar.share !== null ? <tspan className="label soft">{`  ${bar.share}%`}</tspan> : null}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function SalesChart() {
  const { result, error } = useStockroomApp("StockroomSalesChart");

  if (error) return <p className="sr-error">Couldn't connect to the chat: {error.message}</p>;
  if (!result) return <p className="sr-muted">Loading sales…</p>;

  const summary = summaryOf(result);
  // An error, or no structured content: show the tool's own words instead.
  if (result.isError || !summary) {
    const text = textOf(result.content) || "The sales summary couldn't be shown.";
    return <p className={result.isError ? "sr-error" : undefined}>{text}</p>;
  }

  const bars = barsOf(summary);
  const period =
    summary.from || summary.to
      ? `${summary.from ? formatDate(summary.from) : "start"} to ${summary.to ? formatDate(summary.to) : "latest"}`
      : "All time";
  const groupWord = summary.group_by === "month" ? "months" : `${summary.group_by}s`;

  return (
    <div className="sr-card chart">
      <div className="chart-head">
        <strong>Revenue by {summary.group_by}</strong>
        <span className="sr-muted">{period}</span>
      </div>
      <div className="chart-totals">
        <div>
          <span className="sr-muted">Revenue</span>
          <strong>{formatPkr(summary.totals.revenue)}</strong>
        </div>
        <div>
          <span className="sr-muted">Orders</span>
          <strong>{formatCount(summary.totals.orders)}</strong>
        </div>
        <div>
          <span className="sr-muted">Units</span>
          <strong>{formatCount(summary.totals.units)}</strong>
        </div>
      </div>
      {bars.length === 0 ? (
        <p className="sr-muted">No sales in this period.</p>
      ) : (
        <>
          <Chart bars={bars} />
          {summary.groups_total > summary.groups_shown && (
            <p className="sr-muted">
              Showing the {summary.group_by === "month" ? "latest" : "top"} {summary.groups_shown} of {summary.groups_total} {groupWord}. Ask for more, or narrow the dates, to see others.
            </p>
          )}
        </>
      )}
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SalesChart />
    </StrictMode>,
  );
}
