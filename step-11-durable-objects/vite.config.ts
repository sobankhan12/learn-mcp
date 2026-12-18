import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// How `cf dev`, `cf build` and `cf deploy` bundle the Worker. Its name,
// bindings and compatibility date are in cloudflare.config.ts. The widgets'
// browser code has its own build, in vite.widgets.config.ts.
export default defineConfig({
  plugins: [cloudflare()],
  resolve: {
    // Better Auth imports Zod as "zod/v4" while our code and the MCP SDK import
    // "zod". Bundled for Workers, the two paths load Zod's classes in an order
    // where `lazy()` runs before `ZodLazy` exists ("ZodLazy is not a
    // constructor" at startup). Pointing "zod/v4" at "zod" makes every package
    // share one copy of Zod 4, which is also smaller.
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
  // The port in BETTER_AUTH_URL for local dev (cloudflare.config.ts). Fail if it is taken rather than
  // move to another port, where sign-in would break.
  server: { port: 8787, strictPort: true },
});
