import { createMcpHandler } from "agents/mcp/server";
import { authFromEnv, PAGES } from "./auth/auth";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage } from "./auth/pages";
import { protectMcp } from "./auth/protect-mcp";
import { consumeDeadLetters, consumeImportBatch, ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "./imports/consumer";
import { consumeEventBatch, consumeEventDeadLetters } from "./events/consumer";
import { EVENTS_DLQ, EVENTS_QUEUE } from "./events/queue";
import { createServer } from "./server";

// Step 11: the Durable Object class must be exported from the Worker's main
// module, so the runtime can find it (exports.UserState in cloudflare.config.ts).
export { UserState } from "./state/user-state";
// Step 15: one object per company, for its webhook subscriptions.
export { CompanyEvents } from "./state/company-events";
// Step 13: the Workflow class, exported from the main module for the same
// reason (exports.SalesReportWorkflow in cloudflare.config.ts).
export { SalesReportWorkflow } from "./reports/workflow";

/**
 * Root discovery paths some clients try, mapped to where Better Auth serves
 * each document. The issuer is <origin>/api/auth, so RFC 8414 puts the OAuth
 * metadata at /.well-known/oauth-authorization-server/api/auth, while OpenID
 * Connect Discovery appends to the issuer: /api/auth/.well-known/openid-configuration.
 */
const ROOT_DISCOVERY = new Map([
  ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api/auth"],
  ["/.well-known/openid-configuration", "/api/auth/.well-known/openid-configuration"],
]);

// Created once, when the Worker starts. The handler itself holds no request
// data: on every request it calls createServer() to build a fresh McpServer,
// so any copy of this Worker can answer any request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Wrap the handler in fetch() rather than exporting it directly, because
// Wrangler treats a function default export as a WorkerEntrypoint class.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, OAuth (/api/auth/oauth2/*), JWKS and its API.
    // Discovery documents live at the root, because clients look for them
    // there (RFC 8414 and RFC 9728); Better Auth's plugins answer them too:
    //   /.well-known/oauth-protected-resource[/mcp]       which server protects /mcp
    //   /.well-known/oauth-authorization-server[/api/auth] how to get a token
    //   /.well-known/openid-configuration                  the same, OpenID style
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      const auth = authFromEnv(env);
      // Some clients only try the root path, so answer it with the same document.
      const target = ROOT_DISCOVERY.get(pathname);
      if (target) {
        const url = new URL(request.url);
        url.pathname = target;
        return auth.handler(new Request(url, request));
      }
      return auth.handler(request);
    }

    // The sign-in flow's own pages (see src/auth/pages.ts).
    if (request.method === "GET") {
      if (pathname === PAGES.signIn) return signInPage();
      if (pathname === PAGES.selectCompany) return selectCompanyPage();
      if (pathname === PAGES.consent) return consentPage();
      if (pathname === PAGES.acceptInvitation) return acceptInvitationPage();
    }

    // /mcp needs a valid access token. protectMcp verifies it, looks up the
    // caller's current membership and role, and passes the tenant context to
    // every handler (src/auth/protect-mcp.ts, src/tenant/context.ts).
    // A browser's CORS preflight (OPTIONS) never carries a token, so it goes
    // straight to the handler, which answers it without running any MCP code.
    if (pathname === "/mcp") {
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return protectMcp(request, env, handler);
    }

    return new Response("Not Found", { status: 404 });
  },

  // Step 12: the queue consumers (src/imports/consumer.ts, and from step 15
  // src/events/consumer.ts). Cloudflare calls
  // this with a batch from one queue at a time; batch.queue says which. Each
  // message is acked or retried inside, so this never throws for one bad
  // message (a throw here would retry the whole batch).
  async queue(batch, env) {
    switch (batch.queue) {
      case ORDER_IMPORTS_QUEUE:
        await consumeImportBatch(batch.messages, env);
        return;
      case ORDER_IMPORTS_DLQ:
        await consumeDeadLetters(batch.messages);
        return;
      case EVENTS_QUEUE:
        await consumeEventBatch(batch.messages, env);
        return;
      case EVENTS_DLQ:
        await consumeEventDeadLetters(batch.messages);
        return;
      default:
        // A queue this Worker doesn't know: leave its messages for their own consumer to fix.
        console.error(JSON.stringify({ event: "queue_unknown", queue: batch.queue }));
        batch.retryAll({ delaySeconds: 600 });
    }
  },
} satisfies ExportedHandler<Env>;
