import {
  useApp,
  useHostStyles,
  type App,
  type McpUiHostContext,
  type McpUiToolResultNotification,
} from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

/** A tool's result as the host passes it in: content, structuredContent, isError. */
export type ToolResult = McpUiToolResultNotification["params"];

/**
 * Connects a widget to the host, the same way in every widget.
 *
 * Only standard MCP Apps APIs are used here (no window.openai, nothing
 * Claude-only), so the same widget runs in Claude and in ChatGPT.
 *
 * - useApp makes the App, adds our listeners BEFORE it connects (so the first
 *   tool input and result aren't missed), then connects to the host.
 * - autoResize lets the iframe's height follow what we render.
 * - useHostStyles copies the host's theme (light or dark, set as data-theme on
 *   <html>) and its colour and font variables onto the page, so the widget
 *   looks like part of the chat. theme.css has fallbacks for hosts that send
 *   no variables.
 * - safeAreaInsets (notches, the chat's input box on a phone) become CSS
 *   padding variables, used by body in theme.css.
 *
 * We use addEventListener, not the on* setters, so we never replace a
 * handler that useHostStyles added for the same event.
 *
 * Returns the arguments the tool was called with, its latest result (both
 * null until they arrive) and the App, which widgets use to call tools back.
 */
export function useStockroomApp(name: string): {
  app: App | null;
  input: Record<string, unknown> | null;
  result: ToolResult | null;
  error: Error | null;
} {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);
  const { app, error } = useApp({
    appInfo: { name, version: "0.1.0" },
    capabilities: {},
    autoResize: true,
    onAppCreated: (created) => {
      created.addEventListener("toolinput", (params) => setInput(params.arguments ?? {}));
      created.addEventListener("toolresult", (params) => setResult(params));
      created.addEventListener("hostcontextchanged", applySafeArea);
    },
  });
  useHostStyles(app, app?.getHostContext());
  applySafeArea(app?.getHostContext());
  return { app, input, result, error };
}

function applySafeArea(context: Partial<McpUiHostContext> | undefined): void {
  const insets = context?.safeAreaInsets;
  if (!insets) return;
  const root = document.documentElement.style;
  root.setProperty("--sr-safe-top", `${insets.top}px`);
  root.setProperty("--sr-safe-right", `${insets.right}px`);
  root.setProperty("--sr-safe-bottom", `${insets.bottom}px`);
  root.setProperty("--sr-safe-left", `${insets.left}px`);
}
