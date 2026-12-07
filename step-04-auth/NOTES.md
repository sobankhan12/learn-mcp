https://learn-mcp-step-04.soban-mcp.workers.dev/mcp

# Step 04 notes

The step 03 notes server, now behind sign-in. Better Auth runs inside the same Worker as the OAuth 2.1 authorization server, with its data in D1 (`learn-mcp-step-04-auth`). Every user belongs to a company with a role (`admin` or `member`), each user's notes are private, and an admin-only `list_company_members` tool shows a role check at work. Notes live in this step's own KV namespace (`learn-mcp-step-04-notes`).

## Resources

- Worker: `learn-mcp-step-04`, live deploy version `f1ae1dff-6e0f-4e10-b0aa-e37aab0ceb10`, with preview URLs off.
- KV namespace: `learn-mcp-step-04-notes` (the notes).
- D1 database: `learn-mcp-step-04-auth` (users, sessions, companies, members, OAuth clients, consents, tokens and signing keys; auth data only).
- Secret: `BETTER_AUTH_SECRET`, set with `wrangler secret put` and never committed.

## How it works

- **Sign-in and tokens (`src/auth/auth.ts`).** Better Auth with email and password, the `organization` plugin (companies and the two roles), `jwt` (signing keys and JWKS) and `mcp()` (OAuth 2.1 for MCP clients). Access tokens are bound to `<origin>/mcp` and carry the chosen company as an `org_id` claim. A first sign-up creates a personal company with the user as admin. With more than one company, the user picks one on the select-company page, and that choice goes into the token.
- **How Claude and ChatGPT connect.** Both identify themselves with a Client ID Metadata Document (CIMD): `https://claude.ai/oauth/mcp-oauth-client-metadata` and `https://chatgpt.com/oauth/client.json`. Our own fetcher (`src/auth/client-metadata-fetch.ts`) only reads those two hosts, over HTTPS, refuses redirects (but lets 304 through for revalidation), and caps size and time. Dynamic Client Registration stays on as the fallback the spec still allows (for local tools such as the MCP Inspector), rate-limited to 5 registrations per IP per minute.
- **Protecting `/mcp` (`src/auth/protect-mcp.ts`).** `requireMcpAuth` checks the token's signature, issuer, audience and expiry. A missing or bad token gets `401` with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, which is how clients find where to sign in. Only real access tokens (`typ: at+jwt`) are accepted.
- **Who is calling (`src/auth/caller.ts`).** The user comes from the token's `sub` and the company from `org_id`, never from a tool argument. The role is read from D1's `member` table on every request, so a demotion or removal takes effect on the very next call. A removed user gets `403` (not `401`: the token is still valid, and signing in again would give a token for the same company). The caller reaches tool handlers as the MCP SDK's standard `AuthInfo`, read with `getCaller(ctx)`.
- **Per-user notes (`src/notes/store.ts`).** Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, built in one helper, and every store function takes the caller, so no code path can reach another user's notes. Another user's note ID looks exactly like "not found". The `note://{id}` resources are scoped the same way and marked `cacheScope: "private"`.
- **`list_company_members` (`src/tools/list-company-members.ts`).** Read-only and paginated. An admin gets their own company's members; a member gets a tool error, "Forbidden (403): ... requires the admin role", that the model can explain.

## Decisions

- **D1 for auth, KV for notes.** Auth data is related (users, members, companies, clients, tokens) and must be correct immediately (a removed member is refused on the next call, a refresh token works once), so it needs a SQL database with strong consistency. A note is one self-contained value listed by key prefix, which suits KV; it can take a few seconds to appear in other locations.
- **Email and password, on plain HTML pages.** It is the simplest sign-in that works in every client, and three small pages (sign-in, select company, consent) with a few lines of script are easy to read and audit. Social sign-in and single sign-on can come later.
- **Our own CIMD fetcher.** Better Auth's ready-made fetcher pins DNS with Node's `net` and `tls` modules, which don't exist on Workers, so I wrote a small one on `fetch`: an allowlist of two hosts, HTTPS only, no redirects, a 5 KB and 5-second limit.
- **403, not 401, when someone is removed.** Their token is still valid. A 401 would make the client sign in again, get a token for the same company and loop; a 403 says "you're known, but not allowed here any more", with a message saying what to do.
- **Two roles, no "owner".** Fewer roles means fewer cases to check and test in every tool.
- **Scopes `openid` and `offline_access` only.** We need no profile or email claims: tools get the user from the token.

## The Claude `invalid_scope` bug

My first connection from Claude Desktop failed with "The sign-in service turned down Claude's request to connect". Claude had registered fine through its CIMD document, but it asks for every scope the server advertises. Better Auth's default list advertised `openid profile email offline_access`, while clients were only allowed `openid offline_access`, so the authorize step answered `invalid_scope`. The fix was to set `scopes: ["openid", "offline_access"]`, so the server advertises exactly what a client may get. A regression test replays Claude's request with every advertised scope and expects to reach the sign-in page.
- **One secret.** D1 and KV are bindings, so the Worker holds no database password. The only secret is `BETTER_AUTH_SECRET` (set with `wrangler secret put`, and in `.dev.vars` locally). It signs session cookies and encrypts the token signing keys stored in D1, so changing it signs everyone out.

## Security review

Fixed: rate limiting switched on explicitly and counted by `CF-Connecting-IP` (not the client-controlled `X-Forwarded-For`); the Worker refuses to run with a missing or short secret; only `at+jwt` access tokens accepted on `/mcp`; client registration rate-limited; a strict nonce-based CSP, `X-Frame-Options: DENY` and `nosniff` on the sign-in pages, and the consent page shows where you'll be sent back; preview URLs off; dev tools updated (`npm audit`: 0 vulnerabilities).

Accepted for now:

- A token stays valid for up to an hour after its app is disabled or the user signs out. Membership and role are still rechecked on every call, so removing someone takes effect at once.
- Email addresses aren't verified at sign-up. A new account only gets its own empty company, so it can't reach anyone's data.
- An invitation can be accepted by an account whose email isn't verified. The risk is low while invitation IDs are only seen by the admin who created them.

## How to test it by hand

- **Claude (claude.ai and Claude Desktop):** add a custom connector with the URL above, click Connect, create an account or sign in, choose a company if asked, and click Allow. Then save, list and read notes, and ask "Who is in my company?".
- **ChatGPT:** add the same URL as a custom MCP server in ChatGPT Plugins with OAuth. If the browser is still signed in from Claude, it goes straight to the consent page; that's expected.
- **A second user:** connect from an incognito window and create another account. It must not see the first account's notes, and its member list shows only itself.
- **Roles:** an admin can invite someone with Better Auth's organization API from the browser console (`invite-member`, then the invitee calls `accept-invitation`). The invitee then gets the select-company page, and as a member is refused by `list_company_members`. Promoting, demoting or removing them (`update-member-role`, `remove-member`) takes effect on their next message.

## Testing

- `npm test` runs 64 tests in the Workers runtime, getting real tokens through the server's own OAuth flow: discovery documents, `/mcp` without a token or with a wrong one, the caller seen by tool handlers, role changes and removal, cross-user and cross-company note isolation, the admin-only tool, the CIMD fetcher (301, 302, 303, 307, 308 refused; 304 passed through), and the security fixes above. The 12 notes, resources and prompt tests from step 03 still pass.
- Connected and signed in from Claude Desktop and ChatGPT (`claude.png`, `chatgpt.png`). A second account in an incognito window saw none of the first account's notes.

## Project defence

Project defence video: TODO (add link)

## Reflection

### What I learned

TODO: write in your own words

### What was hard and how I got past it

TODO: write in your own words

### What I will learn next on my own

TODO: write in your own words
