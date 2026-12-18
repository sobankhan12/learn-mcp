import { bindings, defineConfig, exports } from "cf/config";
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
    name: "learn-mcp-step-11",
    entrypoint,
    // Set to the day this step was created, in UTC. Node.js compatibility is on
    // by default from 2026-08-04, so no nodejs_compat flag is needed.
    // Step 11 was created on 2026-12-17, but the local runtime (workerd, used by
    // cf dev and the tests) supports dates only up to 2026-12-15, so this is
    // the newest date that runs both locally and in production.
    compatibilityDate: "2026-12-15",
    observability: { enabled: true },
    // Step 11: the classes this Worker exports. Declaring UserState here makes
    // Cloudflare create its Durable Object namespace on the first deploy, with
    // SQLite storage (the recommended backend; the class uses ctx.storage.sql).
    // It replaces Wrangler's "migrations" list.
    exports: {
      UserState: exports.durableObject({ storage: "sqlite" }),
    },
    // Serve only at the workers.dev URL. Preview URLs would add another public
    // URL for every uploaded version, each with its own copy of this sign-in
    // server, and their origin doesn't match BETTER_AUTH_URL anyway.
    workersDev: true,
    previewUrls: false,
    env: {
      // Better Auth's public origin: the issuer, redirects and the MCP resource
      // (<this URL>/mcp) are built from it. Local dev gets its own value here,
      // because with cf a value in .dev.vars does not override a text binding
      // (with Wrangler it did). The port is set in vite.config.ts.
      BETTER_AUTH_URL: bindings.text(
        mode === "development" ? "http://localhost:8787" : "https://learn-mcp-step-11.soban2.workers.dev",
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
      // The config (learn-mcp-step-11-neon) points at the step-11 branch's DIRECT
      // host (Hyperdrive does the pooling, so Neon's pooler isn't needed), logged
      // in as the connector role stockroom_app (db/migrations/0006), never the
      // owner. docs/cloudflare-cli-with-your-agent.md shows how it is created.
      // Query caching is OFF: the cache keys on the SQL text and parameters only,
      // not on the company set in the transaction, so it could hand one company
      // another company's rows (book lesson 19.9).
      // No connection string lives in this file. Locally, `npm run dev` connects
      // to the step-11-dev branch through the string in the git-ignored .env
      // (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE).
      //
      // Step 7: one binding per database (TENANCY.md). HYPERDRIVE is the shared
      // database, used by every company with no row (or a 'shared' row) in the
      // tenants table. Each dedicated (enterprise) company gets its own Neon
      // database and its own binding, HYPERDRIVE_<NAME>, named in its tenants row;
      // the tenant router (src/db/router.ts) picks it. Every config has caching
      // off and logs in as that database's own stockroom_app.
      HYPERDRIVE: bindings.hyperdrive({ id: "641c86122cf941c0ac563455c82422ab" }),
      // The enterprise demo company (learn-mcp-step-11-enterprise-demo): Neon
      // project learn-mcp-step-07-enterprise, branch step-11. Locally,
      // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_DEMO
      // in .env points at that project's step-11-dev branch.
      HYPERDRIVE_ENTERPRISE_DEMO: bindings.hyperdrive({ id: "f896fc2fd72446c990ca2d1aba5fdc89" }),
      // Workers KV (learn-mcp-step-11-settings): a per-company cache of company
      // settings (step 7). Keys are built with tenantKey(): org:<orgId>:settings.
      // Neon is the source of truth; update_company_settings deletes the key
      // after writing. KV may serve a value up to about a minute old in other
      // locations, which is fine for settings and is why nothing else is kept here.
      SETTINGS_CACHE: bindings.kv({ id: "b3501df74bc64bf88154cfc4bbe8b827" }),
      // Better Auth's database: users, sessions, companies, members and OAuth
      // clients and tokens. D1 holds auth data only; business data never goes
      // here. Migrations live in ./migrations (generated with `npm run
      // auth:generate`) and are applied by database ID with
      // `npm run db:migrate:local` / `npm run db:migrate:remote`.
      // Step 11: per-user state (src/state/user-state.ts): one UserState object
      // per signed-in user in a company, reached with
      // getByName("org:<orgId>:user:<userId>") through src/state/user-state-stub.ts.
      // The class lives in this same Worker, the one that serves /mcp.
      USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-11", exportName: "UserState" }),
      DB: bindings.d1({ name: "learn-mcp-step-11-auth", id: "72f0a73e-7bf6-4ad5-ae61-ee9f4a16cfad" }),
    },
  },
}));
