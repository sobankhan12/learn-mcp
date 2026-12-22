import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  ProtocolError,
  ProtocolErrorCode,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The MCP Tasks extension (io.modelcontextprotocol/tasks), spec version
 * 2026-07-28: the wire shapes and the rules every task method shares.
 * TASKS.md explains the lifecycle; the spec is
 * https://github.com/modelcontextprotocol/ext-tasks/blob/main/specification/2026-07-28/tasks.md
 *
 * Why our own code: the MCP SDK version Cloudflare's agents package pairs
 * with (2.4.0) knows only the older 2025-11-25 task design. SDK 2.6.0 adds
 * the extension (`@modelcontextprotocol/server/ext/tasks`), and these names
 * follow its API, so moving to it later is a swap of this file and
 * src/tasks/extension.ts, not a rewrite of the report task.
 */

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export const TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** The fields every task carries, in every state. */
export interface Task {
  taskId: string;
  status: TaskStatus;
  /** Shown to the user or the model: what the task is doing, or why it ended. */
  statusMessage?: string;
  /** ISO 8601, UTC. */
  createdAt: string;
  lastUpdatedAt: string;
  /** How long after createdAt the server keeps the task, in ms; null means for ever. */
  ttlMs: number | null;
  /** How often the client should poll tasks/get, in ms. */
  pollIntervalMs?: number;
}

/** A tool result, as a completed task carries it. */
export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** What tasks/get answers: the task plus what its state adds (result, error or inputRequests). */
export type DetailedTask =
  | (Task & { status: "working" | "cancelled" })
  | (Task & { status: "completed"; result: ToolResult })
  | (Task & { status: "failed"; error: { code: number; message: string } })
  | (Task & { status: "input_required"; inputRequests: Record<string, { method: string; params: Record<string, unknown> }> });

/**
 * What a tool answers instead of a CallToolResult when the call becomes a
 * task. `resultType: "task"` tells the client it is a handle; the SDK passes
 * a tools/call result's own resultType through unchanged. `content` is the
 * empty list every tool result has, so the SDK's tool-result checks accept it.
 */
export type CreateTaskResult = Task & { resultType: "task"; content: [] };

/** tasks/get (and later tasks/cancel) params. The ID is checked further on; a malformed one is "not found". */
export const taskIdParams = z.object({ taskId: z.string().min(1).max(200) });

/** The client capabilities this request declared in its _meta envelope; {} when it declared none. */
function declaredClientCapabilities(ctx: ServerContext): Record<string, unknown> {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  return isRecord(capabilities) ? capabilities : {};
}

/**
 * Did THIS request say the client supports Tasks? Clients declare it on every
 * request, not once per connection, so it is checked per call: the same user
 * can call from Claude (Tasks) and ChatGPT (no Tasks) with the same token.
 */
export function declaresTasksExtension(ctx: ServerContext): boolean {
  const extensions = declaredClientCapabilities(ctx).extensions;
  return isRecord(extensions) && Object.hasOwn(extensions, TASKS_EXTENSION_ID);
}

/**
 * Did THIS request's client say it can show an elicitation form? A task may
 * ask only for input its client can give (the spec: an input request must be
 * one the client could answer as a standalone request). `elicitation: {}`
 * means form mode, the default; `{ form: {}, url: {} }` names the modes.
 */
export function declaresFormElicitation(ctx: ServerContext): boolean {
  const elicitation = declaredClientCapabilities(ctx).elicitation;
  if (!isRecord(elicitation)) return false;
  return Object.keys(elicitation).length === 0 || Object.hasOwn(elicitation, "form");
}

/** Every tasks/* method refuses a client that didn't declare Tasks, with -32021 (the spec's MUST). */
export function requireTasksExtension(ctx: ServerContext, method: string): void {
  if (declaresTasksExtension(ctx)) return;
  throw new MissingRequiredClientCapabilityError(
    { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
    `${method} needs a request that declares the "${TASKS_EXTENSION_ID}" extension in its client capabilities.`,
  );
}

/**
 * The one answer for a task the caller may not see: unknown, expired, another
 * company's or another user's. All look the same (-32602), so a guessed or
 * leaked ID reveals nothing, not even that the task exists.
 */
export function taskNotFound(): never {
  throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found. It may have expired, or the ID is wrong.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
