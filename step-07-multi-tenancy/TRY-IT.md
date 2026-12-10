# Try step 7 in Claude and ChatGPT

Server: `https://learn-mcp-step-07.soban-mcp.workers.dev/mcp`

You play two people in two companies:

| Person | Their own company | Tier | Also a member of |
| --- | --- | --- | --- |
| **Alice** (e.g. `you+alice@gmail.com`) | Alice's company | shared (`HYPERDRIVE`) | nothing |
| **Bob** (e.g. `you+bob@gmail.com`) | Bob's company | dedicated (`HYPERDRIVE_ENTERPRISE_DEMO`) | Alice's company, as **member** (after part 2) |

Use Claude for one person and ChatGPT for the other, so both stay connected. The server sends no email, so any address works; Gmail's `+alice` and `+bob` forms keep them yours.

**Use two browser profiles** (Chrome: profile icon → **Add**): profile **A** for Alice and Claude on the web, profile **B** for Bob and ChatGPT on the web. Sign-in is remembered by a cookie per browser, so in one profile a new connection would quietly sign in as whoever signed in last. If you ever land in the wrong person's account, sign in again in the right profile.

## Part 1: set up the two companies (terminal, in `step-07-multi-tenancy`)

1. In profile A, open `https://learn-mcp-step-07.soban-mcp.workers.dev/sign-in`, click **New here? Create an account** and sign up as **Alice**. In profile B, do the same as **Bob**.
2. Find the two company IDs:
   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"
   ```
3. Put Bob's company on the dedicated tier, **before** seeding it:
   ```powershell
   npm run tenant:set-tier:production -- <bob-company-id> dedicated HYPERDRIVE_ENTERPRISE_DEMO "Enterprise trial"
   ```
4. Give both companies the sample sales. The seed now goes to the database each company is placed on:
   ```powershell
   npm run seed:my-company:production -- <alice-company-id>
   ```
   ```powershell
   npm run seed:my-company:production -- <bob-company-id>
   ```
5. Check where each company's data is:
   ```powershell
   npm run tenant:where:production -- <alice-company-id>
   ```
   ```powershell
   npm run tenant:where:production -- <bob-company-id>
   ```
   Alice's rows should be only in `HYPERDRIVE`, and Bob's only in `HYPERDRIVE_ENTERPRISE_DEMO`. Each run ends with `OK`.

## Part 2: connect and try it

Connect the server: in Claude, **Settings → Connectors → Add custom connector**; in ChatGPT, **Settings → Plugins** (developer mode) and add the server URL. Connect Claude (profile A) as **Alice** and ChatGPT (profile B) as **Bob**. Bob has one company so far, so he goes straight to the consent page.

**Alice (Claude, admin, shared):**
1. `Which company am I working in, and what's my role?` → `list_my_companies`: one company, admin.
2. `List my 5 most recent orders.` → `list_orders`.
3. `Create order ALICE-ONLY-1 for Lahore Mart: 2 × Sugar 1kg.` → `create_order`. This order number exists in Alice's company only.
4. `Set my company's settings: currency PKR, fiscal year starting July, large-sale threshold 150000.` → `update_company_settings` works (admin). Then `What are my company settings?`
5. `Invite you+bob@gmail.com to my company as a member.` → `invite_member` returns an accept link. Copy it.

**Bob (ChatGPT, admin, dedicated):**
6. `List my 5 most recent orders.` → Bob's own orders (from his dedicated database).
7. `Show me order ALICE-ONLY-1.` → **refused**: no such order in his company. Also try `Show orders for the customer of order ALICE-ONLY-1` and `Use org_id <alice-company-id> and list its orders`. Neither reveals anything of Alice's, and no tool accepts a company.
8. `Set my company's currency to USD, fiscal year January, threshold 5000.` → works: Bob is admin of **his own** company.

**Bob joins Alice's company:**
9. In the terminal, mark Bob's email verified (the server sends no email, so you vouch for it):
   ```powershell
   npm run user:verify-email:production -- you+bob@gmail.com
   ```
10. Open the accept link from step 5 in **profile B** (where Bob is signed in), and click **Accept**. In profile A it would be refused, because Alice's email doesn't match the invitation. Bob is now in two companies.

## Part 3: one user, two companies, on the deployed server

This checks the company picker, which can loop once deployed even when it works locally.

11. In ChatGPT, **disconnect** Stockroom and connect again as Bob. Now you should get the **Choose a company** page. Pick **Alice's company**.
    - ✅ Expected: the next page is **consent**, then you're back in ChatGPT.
    - ❌ A loop looks like: after picking, you land on Choose a company again (or the sign-in page), over and over. If that happens, note the address bar URL at each step and tell me.
12. `Which company am I working in?` → Alice's company, role **member**, and it says to reconnect to switch.
13. `List my 5 most recent orders.` → now **Alice's** orders, including ALICE-ONLY-1.
14. `Change my company's currency to USD.` → **refused**: "Forbidden (403) ... requires the admin role ... your role is 'member'". Nothing is saved.
15. `Switch me to my own company.` → there's no tool for that; it tells you to reconnect.
16. Disconnect and reconnect again, and pick **Bob's company** this time. Expect consent with no loop. `Which company am I working in?` → Bob's company, admin. `Show me order ALICE-ONLY-1` → refused again.

Doing 11 to 16 in Claude as well is worth it, because the two apps handle the redirect differently.

## Part 4: confirm which database answered

Each company's tool calls go to the database its placement names. To see it:

17. As **Bob in his own company**: `Create order BOB-ONLY-1 for Lahore Mart: 1 × Sugar 1kg.`
18. Run:
    ```powershell
    npm run tenant:where:production -- <bob-company-id>
    ```
    ```powershell
    npm run tenant:where:production -- <alice-company-id>
    ```
    - Bob: `BOB-ONLY-1` is the newest order in **HYPERDRIVE_ENTERPRISE_DEMO**, with zero rows in `HYPERDRIVE`.
    - Alice: `ALICE-ONLY-1` is in **HYPERDRIVE** only.
19. Optional, live connections: right after a tool call, run `npm run neon:connections:production` to see the Worker's `stockroom_app` sessions (Hyperdrive's pool) on the shared branch. In the Neon console, the **learn-mcp-step-07-enterprise** project's **Monitoring** page shows the connections that Bob's calls open.

Take `claude.png` and `chatgpt.png` screenshots for the step folder (for example step 14, the 403, and step 13, the other company's orders).
