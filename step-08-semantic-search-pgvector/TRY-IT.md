# Try step 8 in Claude and ChatGPT

Server: `https://learn-mcp-step-08.soban-mcp.workers.dev/mcp`

You play two people, each the admin of their own company. The two companies get different sales policies, so the same question has a different right answer in each:

| Person | Their company | Tier | Policies | Discount without asking | New customer's first order |
| --- | --- | --- | --- | --- | --- |
| **Alice** (e.g. `you+alice8@gmail.com`) | Alice's company | shared (`HYPERDRIVE`) | `policies/standard` | up to 10% | at most 5% off |
| **Bob** (e.g. `you+bob8@gmail.com`) | Bob's company | dedicated (`HYPERDRIVE_ENTERPRISE_DEMO`) | `policies/enterprise` | up to 15% | at most 8% off |

Step 8 has its own sign-in database, so step 7's accounts don't exist here: sign up again. Use **Claude for Alice and ChatGPT for Bob**, in two browser profiles (profile A and profile B), as in step 7, so each browser stays signed in as one person.

## Part 1: set up the two companies (terminal, in `step-08-semantic-search-pgvector`)

1. In profile A, open `https://learn-mcp-step-08.soban-mcp.workers.dev/sign-in`, click **New here? Create an account** and sign up as **Alice**. In profile B, do the same as **Bob**.
2. Find the two company IDs:
   ```powershell
   npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "SELECT o.id, o.name, u.email FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId"
   ```
3. Put Bob's company on the dedicated tier, **before** seeding it:
   ```powershell
   npm run tenant:set-tier:production -- <bob-company-id> dedicated HYPERDRIVE_ENTERPRISE_DEMO "Enterprise trial"
   ```
4. Give both companies the sample sales and products (with their descriptions):
   ```powershell
   npm run seed:my-company:production -- <alice-company-id>
   ```
   ```powershell
   npm run seed:my-company:production -- <bob-company-id>
   ```
5. Load each company's policies and embed its products with bge-m3 (this calls Workers AI with the token in `.env.embed`; it costs a few neurons, inside the free allowance):
   ```powershell
   npm run embed:production -- <alice-company-id>=standard <bob-company-id>=enterprise
   ```
   Each company should report 3 documents and 16 product descriptions, embedded with `@cf/baai/bge-m3` (17 passages for Alice, 16 for Bob).

## Part 2: connect

In Claude (profile A): **Settings → Connectors → Add custom connector**, paste the server URL and connect as **Alice**. In ChatGPT (profile B): **Settings → Plugins** (developer mode), add the server URL and connect as **Bob**.

## Part 3: the four checks

Ask each prompt in both apps unless it says otherwise. Watch which tool is called and what it cites.

**1. A policy question in the user's own words** (Alice, Claude)

> Can I knock 12% off for a brand new client's first purchase?

Expected: `search_sales_policy` cites **Discount policy, line 7** ("A new customer's first order may get at most 5% off"), and the answer is **no, at most 5%**. The question says "knock off", "brand new client" and "purchase"; the rule says "first order", "new customer" and "5% off": it was found by meaning, not by words. (Similarity about 0.71.)

**2. A question the policies don't answer: it must abstain** (both)

> How should we advertise our shop on Instagram?

Expected: `search_sales_policy` returns no passages, `abstained: true`, and the model says the sales policies don't cover it, rather than giving advice as if it were policy. (Nearest rule scores about 0.43, below the 0.5 threshold.) Also try `What's the weather going to be like in Karachi tomorrow?`.

**3. A product search by meaning** (both)

> Do we sell anything I can wash my clothes with? Show the price.

Expected: `find_products` returns **Laundry Powder 2kg** first (about 0.73), citing its description and list price, though the question never says "laundry" or "powder". Also try `What can I use to clean up a baby during a nappy change?` (Baby Wipes 72) and `Something for making daal?` (Red Lentils 1kg).

**4. The same question, each company's own rule** (Alice in Claude, then Bob in ChatGPT)

> How much discount can I give a customer without asking anyone?

Expected:
- **Alice:** Discount policy, line 4: **up to 10%**.
- **Bob:** Discount policy, line 4: **up to 15%**.

Same document name and line, different rule: each answer comes only from the signed-in company's own passages (Alice's from the shared database under row-level security, Bob's from his dedicated database). Then ask each `What about a new customer's first order?` (Alice 5%, Bob 8%) and `How long can a customer return unopened items?` (Alice 14 days, Bob 30 days).

## Part 4 (optional): an admin adds a policy

As **Alice**:

> Add a policy document with ID "delivery" and this text:
> # Delivery terms
>
> 1. Orders placed before 2 pm are delivered the next working day inside the city.
> 2. Delivery is free for orders of PKR 20,000 or more.

The model should show you the rules and ask before calling `add_policy_document` (it replaces any earlier version). Then `Is delivery free on a PKR 25,000 order?` cites **Delivery terms, line 4**. Ask Bob the same: his company has no delivery policy, so he never sees Alice's rule. He may still get a few of his own rules back (delivery sounds close to payment terms, so the nearest scores about 0.55, above the threshold); the model should say they don't answer the question.

Take `claude.png` and `chatgpt.png` screenshots for the step folder: check 4, side by side, shows the most.
