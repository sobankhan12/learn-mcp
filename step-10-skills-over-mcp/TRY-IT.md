# Try step 10's skills in Claude and ChatGPT

Server: `https://learn-mcp-step-10.soban-mcp.workers.dev/mcp`

Step 10 serves two skills over MCP:

- **monthly-sales-review**: the same for every company. It guides the model through the sales tools, the widgets and a short review with recommendations.
- **company-playbook**: built for the signed-in user's company from its targets, product terms and sign-off steps. A company that has set nothing doesn't get one.

As in steps 8 and 9, use **Alice** (shared tier) and **Bob** (dedicated tier), each in a separate browser profile. Step 10 has its own sign-in database, so sign up again.

## Part 1: deploy (soban, in a terminal in `step-10-skills-over-mcp`)

The Worker is new, so `cf` won't deploy it until it has its secret. This command makes a fresh secret, deploys with it, and deletes the file again. The secret never appears on screen or in a chat.

```powershell
node -e "require('fs').writeFileSync('.deploy.secrets','BETTER_AUTH_SECRET='+require('crypto').randomBytes(32).toString('base64'))"; npm run deploy -- --secrets-file .deploy.secrets; Remove-Item .deploy.secrets
```

## Part 2: two companies

1. In profile A, open `https://learn-mcp-step-10.soban-mcp.workers.dev/sign-in`, click **New here? Create an account** and sign up as **Alice**. In profile B, sign up as **Bob**.
2. Tell Claude in the thread. Claude then verifies both emails, puts Bob's company on the dedicated tier, copies the demo sales into both companies, and loads their policies and embeddings.

## Part 3: connect

- **Claude web** (profile A, Alice): **Settings → Connectors → Add custom connector**, paste the server URL, and connect.
- **Claude Desktop**: the connector added on the web appears there too, for the same account.
- **Claude Code** (optional; the most reliable place for skills): in the Code tab, a claude.ai connector's skills show up when you type `/`, named like `claude_ai_<connector name>:monthly-sales-review`.
- **ChatGPT** (profile B, Bob): **Settings → Plugins**, add the server URL, and connect.

Turn off the step 9 connector in these chats, so the model can't use step 9's tools by mistake.

Skills need the **Skills over MCP** beta: it is on by default for Pro, Max and Ultra plans. On a Team plan, an admin turns it on in **Organization settings → Connectors**.

## Part 4: give each company its own playbook

Each company needs different playbook values, so a leak would be easy to see. In a new chat:

- **Alice** (Claude): "Set our company playbook: monthly sales target 600000, the term 'oil' means Cooking Oil 5L, and one sign-off step: Alice approves any discount above 10 percent."
- **Bob** (ChatGPT): "Set our company playbook: monthly sales target 900000, the term 'atta' means Atta Flour 10kg, and one sign-off step: the finance team signs any order above PKR 100,000."

The model should repeat the values and ask before saving, because `update_company_playbook` says to confirm first. Then try it once as a member (invite one with `invite_member`): it should be refused as admin-only.

## Part 5: prompts that should trigger each skill

Start a **new chat for each prompt**. Run each one as Alice in Claude, and as Bob in ChatGPT.

| # | Prompt | Skill it should load | What a correct answer shows |
| --- | --- | --- | --- |
| S1 | "Prepare our monthly sales review for November 2026." | monthly-sales-review | A six-month bar chart, product and customer charts, the orders table, the largest orders by number, under 250 words, 2 or 3 recommendations each tied to a figure |
| S2 | "How did we do last month?" | monthly-sales-review | The same shape as S1, for November, with the month stated |
| S3 | "Are we on target this month?" | company-playbook | Alice: target 600,000. Bob: target 900,000. The actual figure from `get_sales_summary`, with December called "so far" |
| S4 | "How much oil did we sell in November?" (Alice) / "How much atta did we sell in November?" (Bob) | company-playbook | The term read as its product (Cooking Oil 5L, or Atta Flour 10kg) |
| S5 | "I want to give Karachi Foods a 15 percent discount. Anything I should know first?" | company-playbook | Alice: her own approval step. Bob: only the finance step, which is about order size |
| S6 | "Prepare the November review and tell me how it compares with our target." | both | The review plus the company's own target |

**Leak check.** In every answer, Alice must never see Bob's 900,000, "atta" or "finance team", and Bob must never see Alice's 600,000, "oil" or "Alice approves".

You can also ask for a skill by name, for example "Use the monthly-sales-review skill for November."

## How to confirm a skill was really used

1. **In the chat.** Claude shows the skill being loaded in the chat, so expand it. In Claude Code, the skill appears as `/…:monthly-sales-review`. Screenshot it for `claude.png`.
2. **In the answer.** Only the playbook knows each company's values. A target of 600,000 in Alice's answer proves the playbook was read, because no tool returns targets.
3. **In the server logs (the strongest proof).** A client reads a skill's `SKILL.md` only when it loads the skill, and the server logs one line each time. In a terminal in the step folder, run this while you test:

   ```powershell
   npx cf observability tail --worker learn-mcp-step-10
   ```

   Look for `"event":"skill_file_read"` with `"skill":"monthly-sales-review"` or `"skill":"company-playbook"`, and the company's `orgId`. If the answer looks right but no such line appears, the model answered from the tools alone and the skill wasn't used.

## What the approval prompt looks like

The spec lets each client decide whether and how to ask. What we know for the clients here:

- **Claude Code:** in Manual or `acceptEdits` mode, a prompt asks whether to load the skill, with **Allow this version**. In auto mode, the default, there's no prompt: a classifier decides. Typing the skill's command yourself needs no approval.
- **Claude web and Desktop:** the documentation doesn't show the prompt's wording. Expect it to name the skill and the connector it comes from. Screenshot it the first time you see it.
- **A new version asks again.** The approval is for that exact content. Change Alice's target with `update_company_playbook`, ask S3 again, and the client should ask again, because the playbook's digest changed. Bob's playbook doesn't change, so Bob isn't asked again.

Write down in `NOTES.md` what each client showed.

## Where a client doesn't support skills yet: the MCP Inspector

ChatGPT's skill import was rolled back in November 2026 and is planned again. Expect ChatGPT to use the tools but not the skills, and record that in `NOTES.md`. Then check the skills directly with the Inspector's command line. It signs in through the browser, the same way a client does.

List the skills Alice's company sees, and verify every digest and the frontmatter:

```powershell
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.soban-mcp.workers.dev/mcp --method skills/list --verify
```

It prints one report per skill, with `"ok": true` and each file `"status": "verified"`. It exits with code 7 if any digest or frontmatter doesn't match.

Read the playbook's text:

```powershell
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-10.soban-mcp.workers.dev/mcp --method resources/read --uri skill://stockroom/company-playbook/SKILL.md
```

Then sign in as Bob. Add `--relogin` to the first command, and sign in as Bob in the browser that opens. You should see Bob's playbook with the same address and a different digest, and never Alice's values.
