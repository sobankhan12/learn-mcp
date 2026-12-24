import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import copyDemoCompany from "../db/seed/copy-demo-company.sql?raw";
import { exports } from "cloudflare:workers";
import { mcpRequest, type RpcReply, readReply, rpc } from "./helpers/mcp";
import { type Connection, signUpAndConnect } from "./helpers/oauth";
import { withOwnerDb } from "./helpers/owner-db";

/**
 * generate_sales_report as an MCP task (step 14, prompt 3), called as real
 * clients would: one that declares the Tasks extension (it gets a task handle
 * and follows it with tasks/get) and one that doesn't (it gets a report_id,
 * as from start_sales_report). Then the refusals: tasks/* without the
 * declaration, and a task ID of another company, of a colleague, or made up.
 */

const TASKS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let ada: Connection; // admin of company A, with the demo sales data
let max: Connection; // a member of company A
let bob: Connection; // admin of company B
let years: number[]; // company A's years with orders, busiest first

/** A tools/call, with or without the Tasks declaration. */
function callTool(c: Connection, name: string, args: Record<string, unknown>, tasks: boolean): Promise<RpcReply> {
  return rpc(c.accessToken, "tools/call", { name, arguments: args, ...(tasks ? { _meta: TASKS } : {}) }, name);
}

/** tasks/get, sent as the spec asks (the task ID in the Mcp-Name header too). */
function getTask(c: Connection, taskId: string, tasks = true): Promise<RpcReply> {
  return rpc(c.accessToken, "tasks/get", { taskId, ...(tasks ? { _meta: TASKS } : {}) }, taskId);
}

/** Polls tasks/get until the task leaves "working" (the run takes a few seconds against Neon). */
async function followTask(c: Connection, taskId: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 120; i++) {
    const reply = await getTask(c, taskId);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    const task = reply.result ?? {};
    if (task.status !== "working") return task;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("The task was still working after two minutes.");
}

beforeAll(async () => {
  ada = await signUpAndConnect();
  max = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
  bob = await signUpAndConnect();
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('seed.target_org', $1, true)", [ada.orgId]);
    await db.query(copyDemoCompany);
    await db.query("COMMIT");
  });
  years = await withOwnerDb(
    async (db) =>
      (await db.query<{ y: number }>("SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC", [ada.orgId])).rows.map(
        (r) => r.y,
      ),
    { tenant: ada.orgId },
  );
  expect(years.length).toBeGreaterThanOrEqual(2);
});

describe("the Tasks extension", () => {
  it("is declared in server/discover", async () => {
    const reply = await rpc(ada.accessToken, "server/discover", {});
    const capabilities = reply.result?.capabilities as { extensions?: Record<string, unknown> } | undefined;
    expect(capabilities?.extensions?.["io.modelcontextprotocol/tasks"]).toEqual({});
  });
});

describe("generate_sales_report as a task", () => {
  let taskId: string;

  it("answers a Tasks client with a task handle at once, and tasks/get follows it to the built report", async () => {
    const year = years[0] as number;
    const reply = await callTool(max, "generate_sales_report", { year }, true);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    const handle = reply.result ?? {};
    expect(handle.resultType).toBe("task");
    expect(handle.taskId).toMatch(UUID);
    expect(handle.status).toBe("working");
    expect(handle.ttlMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(handle.pollIntervalMs).toBe(5000);
    expect(typeof handle.createdAt).toBe("string");
    taskId = handle.taskId as string;

    // Readable at once: the spec forbids handing out a handle tasks/get can't find.
    const first = await getTask(max, taskId);
    expect(first.error, JSON.stringify(first.error)).toBeUndefined();
    expect(["working", "completed"]).toContain(first.result?.status);
    expect(first.result?.resultType).toBe("complete");

    const done = await followTask(max, taskId);
    expect(done.status).toBe("completed");
    expect(done.taskId).toBe(taskId);
    const result = done.result as { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, unknown> };
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.status).toBe("awaiting_approval");
    expect(result.structuredContent.report_id).toBe(taskId);
    expect((result.structuredContent.summary as { total_orders: number }).total_orders).toBeGreaterThan(0);
    expect(done.statusMessage).toMatch(/approve_report/);

    // The same report is a plain report too: the step 13 status tool sees it.
    const status = await callTool(max, "get_report_status", { report_id: taskId }, false);
    expect((status.result?.structuredContent as { status: string }).status).toBe("awaiting_approval");
  });

  it("refuses another company's task, a colleague's task and a made-up ID with the same 'not found'", async () => {
    const byOther = await getTask(bob, taskId);
    const byColleague = await getTask(ada, taskId); // same company, but ada didn't start it
    const madeUp = await getTask(max, "00000000-0000-4000-8000-000000000000");
    const notAnId = await getTask(max, "not-a-task");
    for (const reply of [byOther, byColleague, madeUp, notAnId]) {
      expect(reply.result).toBeUndefined();
      expect(reply.error?.code).toBe(-32602);
      expect(reply.error?.message).toBe(madeUp.error?.message);
    }
  });

  it("refuses tasks/get from a client that didn't declare Tasks (-32021)", async () => {
    // The SDK sends this error with HTTP 400, so read the reply without rpc()'s 200 check.
    const response = await exports.default.fetch(mcpRequest(max.accessToken, "tasks/get", { taskId }, taskId));
    expect(response.status).toBe(400);
    const reply = await readReply(response);
    expect(reply.error?.code).toBe(-32021);
  });
});

describe("generate_sales_report without Tasks", () => {
  it("answers like start_sales_report: a report_id to follow with get_report_status, never a task", async () => {
    const year = years[1] as number;
    const reply = await callTool(ada, "generate_sales_report", { year }, false);
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    expect(reply.result?.resultType).not.toBe("task");
    expect(reply.result?.taskId).toBeUndefined();
    const text = (reply.result?.content as { text: string }[])[0]?.text ?? "";
    expect(text).toMatch(/get_report_status/);
    const reportId = /report_id ([0-9a-f-]{36})/.exec(text)?.[1];
    expect(reportId).toMatch(UUID);

    // The step 13 status tool follows it, as for start_sales_report.
    const status = await callTool(ada, "get_report_status", { report_id: reportId }, false);
    expect(status.result?.isError).not.toBe(true);
    expect((status.result?.structuredContent as { report_id: string }).report_id).toBe(reportId);
  });
});

// ---- Prompt 4: confirmation, cancellation, and the fallback ----------------

const TASKS_AND_FORMS = {
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} }, elicitation: { form: {} } },
};

/** A long report (two years) from a Tasks client that can show forms. The years are empty ones, so each test has its own. */
async function startLong(c: Connection, year: number): Promise<string> {
  const reply = await rpc(
    c.accessToken,
    "tools/call",
    { name: "generate_sales_report", arguments: { year, last_year: year + 1 }, _meta: TASKS_AND_FORMS },
    "generate_sales_report",
  );
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  expect(reply.result?.resultType, JSON.stringify(reply.result)).toBe("task");
  return reply.result?.taskId as string;
}

function sendTask(c: Connection, method: string, params: Record<string, unknown>): Promise<RpcReply> {
  return rpc(c.accessToken, method, { ...params, _meta: TASKS_AND_FORMS }, params.taskId as string);
}

/** Polls tasks/get until the task reaches one of these statuses. */
async function until(c: Connection, taskId: string, statuses: string[]): Promise<Record<string, unknown>> {
  for (let i = 0; i < 120; i++) {
    const reply = await sendTask(c, "tasks/get", { taskId });
    expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
    if (statuses.includes(reply.result?.status as string)) return reply.result ?? {};
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`The task did not reach ${statuses.join(" or ")} in two minutes.`);
}

/** The Workflow instance's own status, as Cloudflare reports it. */
async function runStatus(taskId: string): Promise<string> {
  const workflow = env.SALES_REPORT as unknown as Workflow;
  return (await (await workflow.get(taskId)).status()).status;
}

async function rowOf(orgId: string, reportId: string): Promise<{ status: string; reason: string | null } | undefined> {
  return withOwnerDb(
    async (db) => (await db.query<{ status: string; reason: string | null }>("SELECT status, reason FROM sales_reports WHERE org_id = $1 AND report_id = $2", [orgId, reportId])).rows[0],
    { tenant: ada.orgId },
  );
}

describe("a report of more than 12 months, as a task", () => {
  it("asks for confirmation with an elicitation form, then runs when the starter confirms with tasks/update", async () => {
    // The year before the demo data starts, then its first year: a two-year report with real orders
    // in it, starting in a year no other test reports on (one report per company and start year).
    const first = Math.min(...years) - 1;
    const taskId = await startLong(max, first);

    const waiting = await until(max, taskId, ["input_required"]);
    const request = (waiting.inputRequests as Record<string, { method: string; params: { mode: string; message: string; requestedSchema: unknown } }>)["confirm-size"];
    expect(request?.method).toBe("elicitation/create");
    expect(request?.params.mode).toBe("form");
    expect(request?.params.message).toMatch(/24 months/);
    expect(request?.params.message).toMatch(/orders/);

    // Only the starter may answer: another company and a colleague (even an admin) get "not found".
    for (const other of [bob, ada]) {
      const refused = await sendTask(other, "tasks/update", { taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } });
      expect(refused.error?.code).toBe(-32602);
    }

    const ack = await sendTask(max, "tasks/update", { taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } } });
    expect(ack.error, JSON.stringify(ack.error)).toBeUndefined();

    const done = await until(max, taskId, ["completed", "cancelled"]);
    expect(done.status).toBe("completed");
    const result = done.result as { isError?: boolean; structuredContent: { status: string; last_year: number; report: { months: unknown[]; last_year: number } } };
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent.status).toBe("awaiting_approval");
    expect(result.structuredContent.last_year).toBe(first + 1);
    // The saved report itself is the task's result: all 24 months.
    expect(result.structuredContent.report.months).toHaveLength(24);
    expect(result.structuredContent.report.last_year).toBe(first + 1);
  });

  it("is cancelled when the starter declines", async () => {
    const taskId = await startLong(max, 2004);
    await until(max, taskId, ["input_required"]);
    await sendTask(max, "tasks/update", { taskId, inputResponses: { "confirm-size": { action: "decline" } } });
    const ended = await until(max, taskId, ["cancelled", "completed"]);
    expect(ended.status).toBe("cancelled");
    expect(ended.statusMessage).toMatch(/chose not to run/);
  });

  it("is cancelled, with the reason, when the starter was removed while it waited", async () => {
    const rem = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
    const taskId = await startLong(rem, 2007);
    await until(rem, taskId, ["input_required"]);

    await env.DB.prepare('DELETE FROM member WHERE "userId" = ? AND "organizationId" = ?').bind(rem.userId, ada.orgId).run();
    // A removed user can't answer at all: protectMcp re-reads the membership on every request.
    const response = await exports.default.fetch(
      mcpRequest(rem.accessToken, "tasks/update", { taskId, inputResponses: { "confirm-size": { action: "accept", content: { confirm: true } } }, _meta: TASKS_AND_FORMS }, taskId),
    );
    expect(response.status).toBe(403);

    // An answer already on its way when they were removed: the run checks again when it arrives.
    const workflow = env.SALES_REPORT as unknown as Workflow;
    await (await workflow.get(taskId)).sendEvent({ type: "size-confirmed", payload: { userId: rem.userId, requestId: crypto.randomUUID(), confirmed: true } });
    for (let i = 0; i < 60; i++) {
      if ((await rowOf(ada.orgId, taskId))?.status !== "needs_confirmation") break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const row = await rowOf(ada.orgId, taskId);
    expect(row?.status).toBe("cancelled");
    expect(row?.reason).toMatch(/removed from the company while it waited/);
  });
});

describe("tasks/cancel", () => {
  it("lets the starter cancel: the task ends cancelled and the Workflow run is terminated", async () => {
    const taskId = await startLong(max, 2010);
    await until(max, taskId, ["input_required"]);
    const ack = await sendTask(max, "tasks/cancel", { taskId });
    expect(ack.error, JSON.stringify(ack.error)).toBeUndefined();

    const ended = await until(max, taskId, ["cancelled"]);
    expect(ended.statusMessage).toMatch(/You cancelled/);
    expect(await runStatus(taskId)).toBe("terminated");
    // Cancelling again changes nothing, and is still acknowledged.
    expect((await sendTask(max, "tasks/cancel", { taskId })).error).toBeUndefined();
  });

  it("refuses another company and a colleague who isn't an admin, and lets an admin of the company cancel", async () => {
    const sue = await signUpAndConnect({ join: { orgId: ada.orgId, role: "member" } });
    const taskId = await startLong(max, 2013);
    await until(max, taskId, ["input_required"]);

    for (const other of [bob, sue]) {
      const refused = await sendTask(other, "tasks/cancel", { taskId });
      expect(refused.error?.code).toBe(-32602);
    }
    expect((await rowOf(ada.orgId, taskId))?.status).toBe("needs_confirmation");

    expect((await sendTask(ada, "tasks/cancel", { taskId })).error).toBeUndefined();
    const ended = await until(max, taskId, ["cancelled"]);
    expect(ended.statusMessage).toMatch(/A company admin cancelled/);
    expect(await runStatus(taskId)).toBe("terminated");
  });

  it("cancel_sales_report (for clients without Tasks) does the same: refuses another company, then cancels and terminates the run", async () => {
    const taskId = await startLong(max, 2022);
    await until(max, taskId, ["input_required"]);

    const byOther = await callTool(bob, "cancel_sales_report", { report_id: taskId }, false);
    expect(byOther.result?.isError).toBe(true);
    expect(await rowOf(ada.orgId, taskId)).toMatchObject({ status: "needs_confirmation" });

    const mine = await callTool(max, "cancel_sales_report", { report_id: taskId }, false);
    expect(mine.result?.structuredContent).toEqual({ report_id: taskId, cancelled: true });
    expect(await rowOf(ada.orgId, taskId)).toMatchObject({ status: "cancelled" });
    expect(await runStatus(taskId)).toBe("terminated");
  });

  it("leaves a finished report alone: the task stays completed", async () => {
    const reply = await callTool(max, "generate_sales_report", { year: 2016 }, true);
    const taskId = reply.result?.taskId as string;
    await until(max, taskId, ["completed"]);
    expect((await sendTask(max, "tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await sendTask(max, "tasks/get", { taskId })).result?.status).toBe("completed");
  });
});

describe("a report of more than 12 months without task confirmation (the two-call fallback)", () => {
  it("answers with the size and starts nothing, then starts with confirm_large: true", async () => {
    const before = await withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1", [ada.orgId])).rows[0]?.n, {
      tenant: ada.orgId,
    });
    const ask = await callTool(ada, "generate_sales_report", { year: 2019, last_year: 2020 }, false);
    const askText = (ask.result?.content as { text: string }[])[0]?.text ?? "";
    expect(askText).toMatch(/Not started yet/);
    expect(askText).toMatch(/24 months/);
    expect(askText).toMatch(/confirm_large: true/);
    // A Tasks client that can't show forms gets the same answer.
    const askTask = await callTool(ada, "generate_sales_report", { year: 2019, last_year: 2020 }, true);
    expect(askTask.result?.resultType).not.toBe("task");
    const after = await withOwnerDb(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1", [ada.orgId])).rows[0]?.n, {
      tenant: ada.orgId,
    });
    expect(after).toBe(before);

    const go = await callTool(ada, "generate_sales_report", { year: 2019, last_year: 2020, confirm_large: true }, false);
    const goText = (go.result?.content as { text: string }[])[0]?.text ?? "";
    const reportId = /report_id ([0-9a-f-]{36})/.exec(goText)?.[1] as string;
    expect(reportId).toMatch(UUID);
    // Confirmed already, so it never waits: get_report_status follows it to the built report.
    for (let i = 0; i < 120; i++) {
      const s = (await callTool(ada, "get_report_status", { report_id: reportId }, false)).result?.structuredContent as { status: string; last_year: number };
      expect(s.status).not.toBe("needs_confirmation");
      if (s.status !== "running") {
        expect(s.status).toBe("awaiting_approval");
        expect(s.last_year).toBe(2020);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("The confirmed report was still running after two minutes.");
  });
});
