import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import type { ConfirmSizePayload, ReportStatusPayload } from "../../src/widgets/payloads";
import { formatCount, formatDate, formatPkr, textOf } from "../shared/format";
import "../shared/theme.css";
import { type ToolResult, useStockroomApp } from "../shared/use-stockroom-app";
import "./task-status.css";

/**
 * TaskStatus (step 14): follows a sales report while it is built, then shows
 * the finished report.
 *
 * Shown by generate_sales_report and get_report_status. What the host passes
 * in depends on the client:
 * - A client with MCP Tasks shows the widget with the task's RESULT, so the
 *   first thing it gets is usually the finished report: drawn at once.
 * - A client without Tasks (ChatGPT today) gets { report_id, status:
 *   "running" } straight away. The widget then asks get_report_status every
 *   few seconds, through the host (app.callServerTool), and redraws the
 *   progress bar until the report is built.
 *
 * A report of more than 12 months, in a client that can't ask through a task,
 * first comes back as a size question ({ kind: "confirm_size" }). The widget
 * shows it as a confirmation card: pressing **Run this report** is the user's
 * yes, and calls generate_sales_report again with confirm_large: true, then
 * follows the report it started.
 *
 * The widget calls only get_report_status (with the report_id the server gave
 * it) and generate_sales_report (for that press). That call carries the user's own token, so
 * the server's company and starter checks apply exactly as for the model.
 */

/** How often to ask while the report is being built; the tasks/get poll interval is the same. */
const POLL_MS = 3_000;
/** Stop asking after this long; a "Check again" button carries on. Reports take seconds to a few minutes. */
const GIVE_UP_MS = 10 * 60 * 1000;

const STILL_MOVING = new Set<ReportStatusPayload["status"]>(["running", "needs_confirmation"]);

/** The report status in a tool result, or null if this result has none (an error, or the size question). */
function statusOf(result: ToolResult | null): Partial<ReportStatusPayload> | null {
  const s = result?.structuredContent as Partial<ReportStatusPayload> | undefined;
  return s && typeof s.report_id === "string" && typeof s.status === "string" ? s : null;
}

/** The size question of a long report, if this result is one. */
function questionOf(result: ToolResult | null): ConfirmSizePayload | null {
  const q = result?.structuredContent as Partial<ConfirmSizePayload> | undefined;
  return q?.kind === "confirm_size" && typeof q.year === "number" && typeof q.last_year === "number" ? (q as ConfirmSizePayload) : null;
}

/**
 * The confirmation card. Nothing has started yet; Run starts it (the press is
 * the user's yes) and hands the started report back, which the widget then
 * follows like any other.
 */
function ConfirmCard({ app, question, onStarted }: { app: App | null; question: ConfirmSizePayload; onStarted: (s: Partial<ReportStatusPayload>) => void }) {
  const [state, setState] = useState<"ask" | "starting" | "declined">("ask");
  const [problem, setProblem] = useState<string | null>(null);
  const period = `${question.year} to ${question.last_year}`;

  async function run() {
    if (!app) return;
    setState("starting");
    setProblem(null);
    try {
      const reply = await app.callServerTool({
        name: "generate_sales_report",
        arguments: { year: question.year, last_year: question.last_year, confirm_large: true },
      });
      const started = statusOf(reply);
      if (reply.isError || !started) {
        setProblem(textOf(reply.content) || "The report couldn't be started.");
        setState("ask");
        return;
      }
      onStarted(started);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "The report couldn't be started.");
      setState("ask");
    }
  }

  return (
    <div className="sr-card ts">
      <div className="ts-head">
        <strong>Sales report {period}</strong>
        <span className="ts-badge needs_confirmation">{state === "declined" ? "Not started" : "Needs your OK"}</span>
      </div>
      <p className="ts-ask">This report covers more than a year of orders. Run it?</p>
      <div className="ts-facts">
        <div>
          <span className="sr-muted">Period</span>
          <strong>{monthLabel(`${question.year}-01`)} to {monthLabel(`${question.last_year}-12`)}</strong>
        </div>
        <div>
          <span className="sr-muted">Months</span>
          <strong>{question.months}</strong>
        </div>
        <div>
          <span className="sr-muted">Orders to read</span>
          <strong>{formatCount(question.orders)}</strong>
        </div>
        <div>
          <span className="sr-muted">Pages</span>
          <strong>{question.pages}</strong>
        </div>
      </div>
      {state === "declined" ? (
        <p className="sr-muted">Not started. Ask again whenever you want it.</p>
      ) : (
        <div className="ts-actions">
          <button type="button" className="ts-primary" disabled={!app || state === "starting"} onClick={run}>
            {state === "starting" ? "Starting…" : "Run this report"}
          </button>
          <button type="button" disabled={state === "starting"} onClick={() => setState("declined")}>
            Not now
          </button>
        </div>
      )}
      {problem && <p className="sr-error">{problem}</p>}
    </div>
  );
}

/** The text for the step the run is on, from the row the Workflow's steps keep up to date. */
function stepLabel(s: Partial<ReportStatusPayload>): string {
  const step = s.current_step ?? "queued";
  if (s.status === "needs_confirmation") return "Waiting for you to confirm the size of this report in the chat.";
  if (step === "queued" || step === "register") return "Starting…";
  if (step === "plan-pages") return "Counting the orders to read…";
  if (step === "confirmed") return "Confirmed. Reading the orders…";
  if (step.startsWith("read-page-")) return s.pages_total ? `Reading orders: ${s.pages_done ?? 0} of ${s.pages_total} pages` : "Reading orders…";
  if (step === "compute-totals") return "Adding up the totals…";
  if (step === "save-report") return "Saving the report…";
  return "Working…";
}

/**
 * How far along, from 0 to 1. Reading pages is most of the work, so it fills
 * 10% to 90%; the steps before and after take the rest. Real progress from
 * the row, never a guess from the time passed.
 */
function fraction(s: Partial<ReportStatusPayload>): number {
  const step = s.current_step ?? "queued";
  if (step === "compute-totals") return 0.92;
  if (step === "save-report") return 0.97;
  if (step.startsWith("read-page-") && s.pages_total) return 0.1 + 0.8 * ((s.pages_done ?? 0) / s.pages_total);
  if (step === "plan-pages" || step === "confirmed" || step === "confirm-size") return 0.08;
  return 0.03;
}

function periodOf(s: Partial<ReportStatusPayload>): string {
  return s.last_year && s.last_year !== s.year ? `${s.year} to ${s.last_year}` : String(s.year ?? "");
}

/** "2026-06" -> "Jun 2026". */
function monthLabel(value: string): string {
  return /^\d{4}-\d{2}$/.test(value) ? formatDate(`${value}-01`).replace(/^1 /, "") : value;
}

function Progress({ status }: { status: Partial<ReportStatusPayload> }) {
  const waiting = status.status === "needs_confirmation";
  const pct = Math.round(fraction(status) * 100);
  return (
    <div className="ts-progress">
      <div
        className={`ts-bar${waiting ? " waiting" : ""}`}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label="Report progress"
      >
        <div className="ts-fill" style={{ width: `${pct}%` }} />
      </div>
      <p className="ts-step">{stepLabel(status)}</p>
      {waiting && status.planned_orders != null && (
        <p className="sr-muted">{formatCount(status.planned_orders)} orders to read, which is more than a year of orders.</p>
      )}
    </div>
  );
}

/** Sales by month as small columns: up to 36 of them, so the bars stay readable side by side. */
function MonthColumns({ months }: { months: { month: string; sales: string; orders: number }[] }) {
  const values = months.map((m) => Number(m.sales));
  const max = Math.max(...values, 1);
  const width = 600;
  const height = 120;
  const gap = months.length > 24 ? 2 : 4;
  const col = (width - gap * (months.length - 1)) / months.length;
  return (
    <svg className="ts-months" viewBox={`0 0 ${width} ${height + 18}`} role="img" aria-label="Sales by month">
      {months.map((m, i) => {
        const h = Math.max((values[i] ?? 0) / max * height, (values[i] ?? 0) > 0 ? 2 : 0);
        const x = i * (col + gap);
        // A label under January (and the first month), so the years are easy to see.
        const label = i === 0 || m.month.endsWith("-01") ? monthLabel(m.month) : null;
        return (
          <g key={m.month}>
            <title>{`${monthLabel(m.month)}: ${formatPkr(values[i] ?? 0)} from ${formatCount(m.orders)} orders`}</title>
            <rect className="ts-col" x={x} y={height - h} width={col} height={h} rx={2} />
            {label && (
              <text className="ts-axis" x={x} y={height + 14}>
                {label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function Report({ status }: { status: ReportStatusPayload }) {
  const s = status.summary;
  if (!s) return <p className="sr-muted">The report is saved, but its numbers couldn't be read. Ask for get_report_status.</p>;
  return (
    <>
      <div className="ts-totals">
        <div>
          <span className="sr-muted">Sales</span>
          <strong>{formatPkr(Number(s.total_sales))}</strong>
        </div>
        <div>
          <span className="sr-muted">Orders</span>
          <strong>{formatCount(s.total_orders)}</strong>
        </div>
        <div>
          <span className="sr-muted">Units</span>
          <strong>{formatCount(s.total_units)}</strong>
        </div>
        <div>
          <span className="sr-muted">Best month</span>
          <strong>{s.best_month ? monthLabel(s.best_month) : "None"}</strong>
        </div>
      </div>
      {s.months.length > 0 && <MonthColumns months={s.months} />}
      <div className="ts-lists">
        <div>
          <span className="sr-muted">Top products</span>
          <ol>
            {s.top_products.length === 0 ? <li className="sr-muted">None</li> : s.top_products.map((p) => <li key={p.product}>{p.product} <span className="sr-muted">{formatPkr(Number(p.sales))}</span></li>)}
          </ol>
        </div>
        <div>
          <span className="sr-muted">Top customers</span>
          <ol>
            {s.top_customers.length === 0 ? <li className="sr-muted">None</li> : s.top_customers.map((c) => <li key={c.customer}>{c.customer} <span className="sr-muted">{formatPkr(Number(c.sales))}</span></li>)}
          </ol>
        </div>
      </div>
      <p className="sr-muted">
        {status.status === "published"
          ? "Approved and published."
          : "Built and saved. A company admin approves it (approve_report) to publish it."}
      </p>
    </>
  );
}

const BADGE: Record<ReportStatusPayload["status"], string> = {
  running: "Building",
  needs_confirmation: "Needs your OK",
  awaiting_approval: "Awaiting approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function TaskStatus() {
  const { app, result, error } = useStockroomApp("StockroomTaskStatus");
  const [latest, setLatest] = useState<Partial<ReportStatusPayload> | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const [round, setRound] = useState(0);
  const started = useRef(Date.now());

  // A new tool result replaces whatever was polled before.
  useEffect(() => {
    setLatest(statusOf(result));
    started.current = Date.now();
    setGaveUp(false);
  }, [result]);

  // While the report is still moving, ask get_report_status every few seconds.
  const reportId = latest?.report_id;
  const moving = latest?.status !== undefined && STILL_MOVING.has(latest.status);
  useEffect(() => {
    if (!app || !reportId || !moving || gaveUp) return;
    let stopped = false;
    const timer = setTimeout(async () => {
      if (Date.now() - started.current > GIVE_UP_MS) {
        setGaveUp(true);
        return;
      }
      try {
        const reply = await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } });
        if (stopped) return;
        const next = statusOf(reply);
        if (reply.isError || !next) {
          setPollError(textOf(reply.content) || "The report's status couldn't be read.");
        } else {
          setPollError(null);
          setLatest(next);
        }
      } catch (e) {
        if (!stopped) setPollError(e instanceof Error ? e.message : "The report's status couldn't be read.");
      }
      if (!stopped) setRound((n) => n + 1);
    }, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // round re-arms the timer after each answer, so only one request is ever in flight.
  }, [app, reportId, moving, gaveUp, round]);

  if (error) return <p className="sr-error">Couldn't connect to the chat: {error.message}</p>;
  if (!result) return <p className="sr-muted">Starting the sales report…</p>;
  // A long report waiting for the user's OK: the confirmation card, until Run starts it.
  const question = questionOf(result);
  if (question && !latest) {
    return (
      <ConfirmCard
        app={app}
        question={question}
        onStarted={(s) => {
          started.current = Date.now();
          setLatest(s);
        }}
      />
    );
  }
  // An error: the tool's own words.
  if (!latest) {
    const text = textOf(result.content) || "The sales report couldn't be shown.";
    return <p className={result.isError ? "sr-error" : undefined}>{text}</p>;
  }

  const status = latest.status ?? "running";
  const ended = ["failed", "refused", "expired", "cancelled"].includes(status);
  return (
    <div className="sr-card ts">
      <div className="ts-head">
        <strong>Sales report {periodOf(latest)}</strong>
        <span className={`ts-badge ${status}`}>{BADGE[status]}</span>
      </div>
      {STILL_MOVING.has(status) && <Progress status={latest} />}
      {(status === "awaiting_approval" || status === "published") && <Report status={latest as ReportStatusPayload} />}
      {ended && <p className="sr-error">{latest.error ?? `The report was ${status}.`}</p>}
      {pollError && <p className="sr-error">{pollError}</p>}
      {gaveUp && STILL_MOVING.has(status) && (
        <p className="sr-muted">
          Still going after ten minutes.{" "}
          <button
            type="button"
            onClick={() => {
              started.current = Date.now();
              setGaveUp(false);
              setRound((n) => n + 1);
            }}
          >
            Check again
          </button>
        </p>
      )}
    </div>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <TaskStatus />
    </StrictMode>,
  );
}
