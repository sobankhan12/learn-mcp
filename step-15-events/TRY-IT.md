# Step 15: trigger each event and confirm it arrived

Live server: `https://learn-mcp-step-15.soban2.workers.dev/mcp`

Save a screenshot of each client in this folder as `claude.png` and `chatgpt.png`, and write what you saw in `NOTES.md`.

## Before you start (once)

1. In Claude, add the server as a custom connector and sign up as **Alice**. In ChatGPT (Settings, Plugins, add a custom MCP server), sign up as **Bob**. Use two different emails. Each gets a company of their own.
2. Tell Claude in the project thread when both have signed up. Claude copies the demo sales into both companies. Until then there are no customers or products to order.

## Test 1: `order.created`, in both clients

| Step | Say | Expected |
| --- | --- | --- |
| Start | "List the recent events in my company." | `list_recent_events`: no events yet |
| Trigger | "Create order TRY-1 for Lahore Mart: 2 of Sugar 1kg." | `create_order` saves it |
| Confirm | "Any new events since you last looked?" | One `order.created` with TRY-1, Lahore Mart and the total. No email, phone or address |
| Widget | "Show me that order." | `list_orders` with `order_number: TRY-1`: the orders table with one row |
| Again | "Any new events since then?" | None: the same event isn't new twice |

## Test 2: `sales.threshold_reached`, in both clients

| Step | Say | Expected |
| --- | --- | --- |
| Set a target | "Set our monthly sales target to 1,000 PKR." | `update_company_playbook`. Nothing fires yet: changing the target sends nothing |
| Trigger | "Create order TRY-2 for Lahore Mart: 20 of Sugar 1kg." | Saved |
| Confirm | "What events happened just now?" | `order.created` for TRY-2 **and** `sales.threshold_reached` with this month, its total and 1000 |
| Only once | "Create order TRY-3 for Lahore Mart: 1 of Sugar 1kg." Then ask for new events | `order.created` for TRY-3 only. The month was already reported |
| Follow up | "Show what drove it, and offer me the report." | The sales chart for the month, then the offer. Say yes, and the report starts |

If the month's sales are still under 1,000 after TRY-2, order more: the event fires on the order that reaches the target.

## Test 3: another company sees nothing

After Alice has made her orders, ask as Bob: "List all recent events." Bob sees only his own. Alice's order numbers never appear, even if you paste her `cursor` or an `eventId`.

## Test 4: a real webhook, in ChatGPT

Events work only in some ChatGPT conversations: on the web, or in the desktop app when the task runs in the cloud. If ChatGPT says it can't watch for events, note that in `NOTES.md` and use tests 1 and 2 as the proof.

1. As Bob: "Watch for new orders with the Stockroom events. When one arrives, tell me the order number and total."
2. Create an order **from another chat**: "Create order TRY-4 for Lahore Mart: 1 of Sugar 1kg."
3. The event should appear in the first chat within a few seconds.

## Test 5: real polling, in Claude Code

Claude Code needs version 2.1.345 or later (this PC had 2.1.334). Update it, then turn events on in the same terminal:

```powershell
claude update
```

```powershell
$env:CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS = "1"
```

```powershell
claude mcp add --transport http stockroom-events https://learn-mcp-step-15.soban2.workers.dev/mcp
```

```powershell
claude
```

1. Run `/mcp` and sign in as Alice.
2. Say: "Subscribe to order.created from stockroom-events."
3. Create an order as Alice in the Claude app. The event arrives within about a minute, because the client polls every 60 seconds.
4. **Stop the subscription** with `/tasks`, then `x`. A poll every minute keeps the free database awake.

## Check it on the server

Ask Claude in the project thread to run these:

- `npm run events:show:production -- <company-id>` lists the company's saved events and how soon the queue published each one.
- `npx cf workers tail learn-mcp-step-15` shows the log while you test: `events_published`, then `event_delivered` or `event_delivery_failed` for each webhook.
