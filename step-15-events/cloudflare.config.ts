import { bindings, defineConfig, exports, triggers } from "cf/config";
// "cf-worker" imports only the types of the Worker's exports, so the tests know
// what `exports.default` is. Only cf and its Vite and Vitest plugins understand
// it, so the scripts in scripts/ read this file as text instead of importing it.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's configuration, read by the Cloudflare CLI (cf dev, build,
// deploy, workers types), by Cloudflare's Vite plugin and by the tests. It
// replaces wrangler.jsonc, which steps 1 to 9 use. Build settings (the Zod
// alias, the dev port) live in vite.config.ts.
// `mode` is "development" in `cf dev` and "production" in `cf build` and `cf deploy`.
export default defineConfig(({ mode }) => ({
  worker: {
    name: "learn-mcp-step-15",
    entrypoint,
    // Set to the day this step was created, in UTC. Node.js compatibility is on
    // by default from 2026-08-04, so no nodejs_compat flag is needed.
    // Step 15 was created on 2026-12-22, but the local runtime (workerd
    // 1.20261201.1, used by cf dev and the tests) supports dates only up to
    // 2026-12-15, so this is the newest date that runs both locally and in
    // production (the same limit steps 11 to 14 hit).
    compatibilityDate: "2026-12-15",
    observability: { enabled: true },
    // Step 11: the classes this Worker exports. Declaring UserState here makes
    // Cloudflare create its Durable Object namespace on the first deploy, with
    // SQLite storage (the recommended backend; the class uses ctx.storage.sql).
    // It replaces Wrangler's "migrations" list.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
      // Step 15: one object per company, holding its webhook subscriptions
      // (src/state/company-events.ts).
      CompanyEvents: exports.durableObject({ storage: "sqlite" }),
      // Step 13: the generate_sales_report Workflow (src/reports/workflow.ts,
      // WORKFLOWS.md). The map key is the exported class; "name" is the
      // Workflow's stable identity, which instances and their saved steps
      // belong to, so never rename it once runs exist. Cloudflare creates the
      // Workflow on the first deploy: nothing to create by hand.
      SalesReportWorkflow: exports.workflow({
        name: "learn-mcp-step-15-sales-report",
        // At most 5 reports BUILDING at once, so reports never take all of
        // Neon's connections from the chat tools. Instances that are
        // waiting (for approval, from prompt 5) don't count. The free plan
        // allows 100 running instances per account.
        concurrency: { limit: 5 },
      }),
    },
    // Serve only at the workers.dev URL. Preview URLs would add another public
    // URL for every uploaded version, each with its own copy of this sign-in
    // server, and their origin doesn't match BETTER_AUTH_URL anyway.
    workersDev: true,
    previewUrls: false,
    // Step 12: this Worker CONSUMES the order-imports queue (its queue()
    // handler, src/index.ts). The same Worker also PRODUCES to it (the
    // ORDER_IMPORTS binding below), so the import lives in the server that
    // serves /mcp. QUEUES.md explains the plan; the numbers here:
    triggers: [
      triggers.queue({
        name: "learn-mcp-step-15-order-imports",
        // Up to 5 messages per call. Each message holds up to 50 orders, so
        // one call saves at most 250 orders: well inside the 30 s CPU limit,
        // and gentle on the free Neon compute. (Default 10, maximum 100.)
        maxBatchSize: 5,
        // Hand over a smaller batch after 5 s rather than wait for 5
        // messages, so a small import starts at once. (Default 5, max 60.)
        maxBatchTimeout: 5,
        // Retries after the first try: 4 tries in total, then the message
        // moves to the dead-letter queue. Enough to ride out a Neon or
        // Hyperdrive blip; a real bug still ends quickly. (Default 3.)
        maxRetries: 3,
        // Wait 30 s before a retry when the handler throws. The consumer
        // usually retries each message itself with its own, growing delay
        // (30, 60, 120 s), which overrides this.
        retryDelay: 30,
        // At most 5 copies of the consumer at once, so a big import never
        // takes all of Neon's connections from the chat tools. Unset, it
        // would scale up to 250.
        maxConcurrency: 5,
        // Where a message goes when its retries run out. Without this it
        // would be deleted for good. The DLQ is consumed too (below),
        // which marks its orders failed; on Workers Free it keeps messages
        // for 24 hours only.
        deadLetterQueue: "learn-mcp-step-15-order-imports-dlq",
      }),
      // The dead-letter queue's own consumer (src/imports/consumer.ts): it
      // marks each dead message's unsettled orders failed, so the import
      // finishes instead of waiting until the message expires (24 hours on
      // Workers Free, then it would vanish without a trace).
      triggers.queue({
        name: "learn-mcp-step-15-order-imports-dlq",
        // Not urgent: gather up to 10 dead messages, or wait 30 s.
        maxBatchSize: 10,
        maxBatchTimeout: 30,
        // It only writes bookkeeping, so a few spaced-out tries are plenty.
        // It has no dead-letter queue of its own: after these, the message
        // is deleted and logged as retried.
        maxRetries: 3,
        retryDelay: 60,
        // One at a time is enough for a trickle of dead messages.
        maxConcurrency: 1,
      }),
      // Step 15: the events queue (src/events/consumer.ts, EVENTS.md). It
      // turns outbox rows into webhook deliveries, so a slow subscriber never
      // holds up the tool call that saved the order.
      triggers.queue({
        name: "learn-mcp-step-15-events",
        // A batch's messages run side by side and each uses a database
        // connection, so batches are small: at most 5 x 3 = 15 connections.
        maxBatchSize: 5,
        maxConcurrency: 3,
        // An event should arrive soon, so wait only 1 s for more messages.
        maxBatchTimeout: 1,
        // 4 tries in total. The consumer sets each delay itself (30, 60, 120 s).
        maxRetries: 3,
        retryDelay: 30,
        deadLetterQueue: "learn-mcp-step-15-events-dlq",
      }),
      // Deliveries given up on: marked so in the company's ledger.
      triggers.queue({
        name: "learn-mcp-step-15-events-dlq",
        maxBatchSize: 10,
        maxBatchTimeout: 30,
        maxRetries: 3,
        retryDelay: 60,
        maxConcurrency: 1,
      }),
    ],
    env: {
      // Better Auth's public origin: the issuer, redirects and the MCP resource
      // (<this URL>/mcp) are built from it. Local dev gets its own value here,
      // because with cf a value in .dev.vars does not override a text binding
      // (with Wrangler it did). The port is set in vite.config.ts.
      BETTER_AUTH_URL: bindings.text(
        mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-15.soban2.workers.dev",
      ),
      // Only declared here, never given a value: `npx cf workers secrets update
      // BETTER_AUTH_SECRET` sets it for production, and .dev.vars holds the local one.
      BETTER_AUTH_SECRET: bindings.secret(),
      // Step 8: which embedder turns text into vectors (src/embeddings/embed.ts).
      // "bge-m3" calls @cf/baai/bge-m3 through the AI binding below; the tests
      // set "test" (vitest.config.ts) for the deterministic stand-in.
      EMBEDDINGS: bindings.text("bge-m3"),
      // Workers AI (step 8): embeds questions and new policy documents with
      // @cf/baai/bge-m3 (1,024 numbers per text). The binding needs no key: the
      // Worker's own account pays, after the free 10,000 neurons a day. Workers
      // AI always runs on Cloudflare, so `npm run dev` uses the real model too
      // (it needs `npx cf auth login`); the tests never touch it.
      AI: bindings.ai(),
      // Business data lives in Neon Postgres, reached with node-postgres (pg)
      // through Hyperdrive, which keeps a pool of warm connections to Neon close
      // to the database, so each request skips the TLS and login round trips.
      // The config (learn-mcp-step-15-neon) points at the step-15 branch's DIRECT
      // host (Hyperdrive does the pooling, so Neon's pooler isn't needed), logged
      // in as the connector role stockroom_app (db/migrations/0006), never the
      // owner. docs/cloudflare-cli-with-your-agent.md shows how it is created.
      // Query caching is OFF: the cache keys on the SQL text and parameters only,
      // not on the company set in the transaction, so it could hand one company
      // another company's rows (book lesson 19.9).
      // No connection string lives in this file. Locally, `npm run dev` connects
      // to the step-15-dev branch through the string in the git-ignored .env
      // (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE).
      //
      // Step 7: one binding per database (TENANCY.md). HYPERDRIVE is the shared
      // database, used by every company with no row (or a 'shared' row) in the
      // tenants table. Each dedicated (enterprise) company gets its own Neon
      // database and its own binding, HYPERDRIVE_<NAME>, named in its tenants row;
      // the tenant router (src/db/router.ts) picks it. Every config has caching
      // off and logs in as that database's own stockroom_app.
      HYPERDRIVE: bindings.hyperdrive({ id: "7fd32cfcb1d44cefbbc6f8b7535d6143" }),
      // The enterprise demo company (learn-mcp-step-15-enterprise-demo): Neon
      // project learn-mcp-step-12-enterprise, branch step-15. Locally,
      // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_DEMO
      // in .env points at that project's step-15-dev branch.
      HYPERDRIVE_ENTERPRISE_DEMO: bindings.hyperdrive({ id: "7c1b552d1fcf4339944bf959c5f60451" }),
      // Workers KV (learn-mcp-step-15-settings): a per-company cache of company
      // settings (step 7). Keys are built with tenantKey(): org:<orgId>:settings.
      // Neon is the source of truth; update_company_settings deletes the key
      // after writing. KV may serve a value up to about a minute old in other
      // locations, which is fine for settings and is why nothing else is kept here.
      SETTINGS_CACHE: bindings.kv({ id: "d1a45c2d985442979fc04baacfad2239" }),
      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients and tokens. D1 holds auth data only; business data never goes
      // here. Migrations live in ./migrations (generated with `npm run
      // auth:generate`) and are applied by database ID with
      // `npm run db:migrate:local` / `npm run db:migrate:remote`.
      // Step 11: per-user state (src/state/user-state.ts): one UserState object
      // per signed-in user in a company, reached with
      // getByName("org:<orgId>:user:<userId>") through src/state/user-state-stub.ts.
      // The class lives in this same Worker, the one that serves /mcp.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-15", exportName: "UserState" }),
      // Step 15: the company's webhook subscriptions, reached with
      // getByName("org:<orgId>") through src/state/company-events-stub.ts.
      COMPANY_EVENTS: bindings.durableObject({ worker: "learn-mcp-step-15", exportName: "CompanyEvents" }),
      // Step 15: the PRODUCER side of the events queue (src/events/queue.ts).
      EVENTS: bindings.queue({ name: "learn-mcp-step-15-events" }),
      // Step 12: the PRODUCER side of the order-imports queue.
      // bulk_import_orders calls env.ORDER_IMPORTS.sendBatch(...) and returns
      // at once; the consumer above does the work later. Messages are JSON
      // (the default content type), each wrapped in the tenant envelope.
      // The step number in the queue names keeps step 13, which copies this
      // config, from taking step 12's messages: a queue has one consumer.
      ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-15-order-imports" }),
      // Step 13: the tools start and look up report runs through this binding:
      // env.SALES_REPORT.create({ id, params }), .get(id), instance.status().
      // The Workflow lives in this same Worker, the one that serves /mcp.
      SALES_REPORT: bindings.workflow({ name: "learn-mcp-step-15-sales-report", worker: "learn-mcp-step-15", exportName: "SalesReportWorkflow" }),
      DB: bindings.d1({ name: "learn-mcp-step-15-auth", id: "bfc744e2-961f-4c9d-adc2-4fb43b81ed2f" }),
    },
  },
}));
