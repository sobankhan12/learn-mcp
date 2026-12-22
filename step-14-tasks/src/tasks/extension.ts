import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { safeErrorSummary } from "../tools/errors";
import { z } from "zod";
import { requireTasksExtension, TASKS_EXTENSION_ID, taskIdParams } from "./protocol";
import { answerReportTask, cancelReportTask, getReportTask } from "./report-task";

/**
 * Adds the Tasks extension to a server (step 14):
 *
 * 1. Declares it, so `server/discover` lists
 *    capabilities.extensions["io.modelcontextprotocol/tasks"]: {}.
 * 2. Answers tasks/get, tasks/cancel and tasks/update. Every task this
 *    server makes is a sales report (generate_sales_report), so each goes
 *    straight to the report task (src/tasks/report-task.ts). cancel and
 *    update answer with an empty acknowledgement, as the spec says.
 *
 * There is no tasks/list: the spec has none, so nobody can list someone
 * else's tasks. Call it before the server connects, like attachSkills.
 */
export function attachTasks(mcp: McpServer): void {
  const server = mcp.server;
  server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  server.setRequestHandler("tasks/get", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasksExtension(ctx, "tasks/get");
    return { resultType: "complete", ...(await safely("tasks/get", () => getReportTask(ctx, taskId))) };
  });

  server.setRequestHandler("tasks/cancel", { params: taskIdParams }, async ({ taskId }, ctx) => {
    requireTasksExtension(ctx, "tasks/cancel");
    await safely("tasks/cancel", () => cancelReportTask(ctx, taskId));
    return { resultType: "complete" };
  });

  server.setRequestHandler("tasks/update", { params: updateParams }, async (params, ctx) => {
    requireTasksExtension(ctx, "tasks/update");
    // inputResponses is a reserved name on the 2026-07-28 revision: the SDK
    // lifts it out of the params before the handler runs and hands it over
    // as ctx.mcpReq.inputResponses. Read it from either place.
    const inputResponses = (ctx.mcpReq as { inputResponses?: Record<string, unknown> }).inputResponses ?? params.inputResponses;
    if (inputResponses === undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "tasks/update needs inputResponses.");
    await safely("tasks/update", () => answerReportTask(ctx, params.taskId, inputResponses));
    return { resultType: "complete" };
  });
}

const updateParams = taskIdParams.extend({ inputResponses: z.record(z.string(), z.unknown()).optional() });

/**
 * "Not found" and bad input (ProtocolErrors) go out as they are. A database
 * or Cloudflare failure becomes a plain internal error with no details, and
 * the details go to the log.
 */
async function safely<T>(method: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error(JSON.stringify({ event: "task_method_failed", method, ...safeErrorSummary(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, `${method} can't be done just now. Try again in a few seconds.`);
  }
}
