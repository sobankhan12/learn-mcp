# Step 15 notes: Business Events over MCP

Live server: `https://learn-mcp-step-15.soban2.workers.dev/mcp` (deployed 2026-12-22, version 9d0e0ce3).
Route: On my own
Hours: total 5
Project defence video: _add the link here_

## What I built

The server now tells clients when something happens in the business, instead of waiting to be asked.

- `order.created`: someone saved an order with `create_order` or `submit_draft`.
- `sales.threshold_reached`: a month's sales reached the company's monthly target. An admin sets the target with `update_company_playbook` (`monthly_sales_target`, from step 10).

A client gets them in one of three ways, all reading the same outbox table, so an event has the same `eventId` on each:

- it asks with `events/poll`;
- it gives us a webhook address with `events/subscribe`, and we POST to it;
- it doesn't support Events, so the model calls the tool `list_recent_events`, and passes its `cursor` back to get only what is new.

`EVENTS.md` has the full plan, and `TRY-IT.md` says how to trigger and confirm each event.

## How to run it

- `npm install`, then `npm run dev` for a local server (copy the `.example` files first and fill in the values).
- `npm run typecheck`, and `npm test` for every test (or `npm run test:quick` and `npm run test:isolation`).
- `npm run events:show -- <orgId>` lists a company's newest events and when each was published.
- `npm run deploy` puts it live.

## How an event travels

```
create_order
  │  1. set a two-minute alarm in the company's object (the safety net)
  │  2. one Postgres transaction: the order + its row in `events`
  │  3. after the commit: a small "publish" message; the tool answers now
  ▼
events queue ─► publish: ask CompanyEvents who subscribed ─► one "deliver" message each
                                                                   │
              still a member? ─► read the event ─► sign ─► check the address ─► POST
```

| If this goes wrong | What happens |
| --- | --- |
| The order is refused or rolled back | Its event is rolled back with it, and nothing is queued |
| The queue is down after the commit | The order still succeeds. The alarm finds the unpublished event about two minutes later |
| A webhook is slow or down | Only its own message waits. 4 tries, about 30, 60 and 120 seconds apart, then the dead-letter queue |
| The queue delivers a message twice | The ledger in `CompanyEvents` has one row per event and subscription, so the second is skipped |
| Two orders cross the target together | They take turns on the company's counter row, so exactly one fires the event |

Delivery is **at least once**. If we send an event and never see the answer, we send it again with the same `webhook-id` and `eventId`, and the receiver drops the copy.

## Where subscriptions and threshold state live

**Subscriptions: one `CompanyEvents` Durable Object per company**, named `org:<orgId>`.

| | One object per user (`UserState`) | One object per company (chosen) |
| --- | --- | --- |
| Sending a company-wide event | List every member, then ask each one's object | Ask one object |
| Who can touch a subscription | Kept apart by the object's name | Kept apart by our code: every row has a user ID |
| If a bug leaks one object | One person's secrets | Every member's secrets |
| Load | Spread out | One object handles the whole company, one call at a time |
| The alarm | Already used for the draft order | Free, so it also looks for events that were never sent |

Both events concern the whole company, so finding every subscriber is the main job, and one object does it in one call. The price is that it holds every member's signing secrets. To pay for that:

- every method checks the company, and works only on rows with the caller's user ID;
- the object signs messages itself, so a secret never leaves it and is never logged;
- a subscription lasts at most 24 hours unless it is renewed, and each user can have 10.

For an event about one person, such as "your draft is about to expire", I would use `UserState`.

**"This target was already reported": in Postgres, not in a Durable Object.** It is the event's unique `dedupe_key`, for example `sales.threshold_reached:2026-12:500000.00`. A Durable Object can't join a Postgres transaction, so an order could roll back and leave the target marked as reported. In the same table, both are saved or neither is.

## From an event to a widget or a report

An event starts nothing by itself. The model reads it, and the event type's description says which tool comes next:

- `order.created` → `list_orders` with the event's `order_number` → the orders table with that one order.
- `sales.threshold_reached` → `get_sales_summary` for that month → the sales chart. Then the model **offers** `generate_sales_report`, and starts the report task only after the user says yes.

Reading is fine without asking. Starting a report writes data and uses the company's limits, and one event reaches every subscriber, so that waits for a person. The advice is in our own description, never in the event's data, because a customer's name is text somebody typed.

`list_orders` got an `order_number` filter for this: the event named an order that no tool could look up.

The full example flow is in `EVENTS.md`, part 2, section 9, and `test/events-flow.test.ts` runs it. The test plays the client, so whether a real model follows the advice still has to be tried in a real client.

## Tenant isolation

- Every event row and queue message carries the envelope: company, user and request.
- The outbox has row-level security like every business table. Another company's cursor is only a number, and gives nothing.
- Right before each POST, the subscriber's membership is read from D1 again. If they were removed, their subscriptions are deleted and the address gets a signed "terminated" message with no event data.
- Queue messages hold IDs only. The event is read when it is sent, under the subscriber's own company.

## Webhook addresses

We check each address ourselves, on subscribing and again before every POST: `https` only, the standard port, a host name rather than an IP address, no local names, every address it resolves to must be public, and redirects are never followed. Before the first event, the address must also repeat a random challenge, so nobody can point our events at a stranger.

One gap remains: a Worker's `fetch` can't be told which IP to use, so the name could change between our check and the connection. An allowlist of known hosts would close it (step 16).

## A bug the tests caught

The outbox queries return the event number as text (`seq::text AS seq`) and ended with `ORDER BY seq`. In Postgres a bare name in `ORDER BY` means the **returned** column, so they sorted as text and event 10 came before event 9. A client reading page by page could have skipped an event. It is now `ORDER BY events.seq`, and a test reads events 9, 10 and 11 one at a time.

## Decisions

- **Bulk imports don't send `order.created`**, because 500 orders would be 500 alerts. They do count towards the target.
- **Changing the target sends nothing by itself.** The next order in that month does.
- **No push (`events/stream`).** It isn't required, and it would hold a connection open for each subscriber.
- **`webhook-id` is not the `eventId`**, as the spec says. ChatGPT's page says they should be equal, so this has to be tried in ChatGPT.

## Client support

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked on 2026-12-24: claude.ai and Claude Desktop are not listed for Events. Claude Code is listed for poll and push (polling needs version 2.1.345 or later). ChatGPT is listed for webhook only. Everyone else uses the tool `list_recent_events`.

## Database

Migration `0019_events_outbox.sql` adds `events` and `event_counters`. It is applied to the dev and production branches, shared and enterprise.

## Tests

Run on 2026-12-22 in the Workers runtime, against a real Neon branch made for each run.

**Full suite: 497 tests in 43 files. 495 passed the first time, and the other 2 passed when run again.**

- `write-limit` ("refuse the 21st write in a minute") failed because its 20 writes took 71 seconds with three test runs sharing the database, so the minute had passed. Run alone: 6 of 6.
- `data-matrix` reported a name of company A in company B's answer. It wasn't a leak: B had typed that name in its own CSV, and B's import status repeated it ("No customer ... in your company"). The import had never finished early enough to show this before. The test now removes the names B typed from that one answer, as it already did for the import call itself. Run again: 8 of 8. The same change went into `cross-tenant`: 25 of 25.

New in this step:

| File | What it proves |
| --- | --- |
| `events-outbox` | An order and its events are saved together or not at all; the target fires once, also when orders cross it together; imports count but don't announce; polling with cursors |
| `events-webhook` | Signed delivery, retries, the dead-letter queue, the alarm that finds unsent events, removed members, limits |
| `events-address` | Refused addresses: http, private and local hosts, redirects |
| `events-isolation` | **One company never receives another's events** by webhook, poll or tool, and **a duplicate delivery is ignored** |
| `events-flow` | From an event to a widget and a report task |
| `events-definitions` | The payloads and `events/list` |

The isolation suites (`test/data-matrix.test.ts`, `test/tenancy/cross-tenant.test.ts`) now also cover the outbox tables and `list_recent_events`.

## Trying it in Claude and ChatGPT

Tested on 2026-12-24. Alice (`alice15@gmail.com`, shared database) used Claude, and Bob (`bob15@gmail.com`, dedicated database) used ChatGPT. Both companies had the demo sales, with no orders in December.

| Test | Claude | ChatGPT |
| --- | --- | --- |
| Create TRY-1, then "Any new events since then" | One `order.created`: TRY-1, Lahore Mart, PKR 350 (`claude.png`) | The same (`chatgpt.png`) |
| Target 1,000, create TRY-2, then "What events happened just now" | `order.created` for TRY-2 (PKR 3,500) and one `sales.threshold_reached`: December at 3,850 (`claude2.png`) | The same (`chatgpt2.png`) |

Both clients used the `list_recent_events` tool. On the server, each company's outbox held exactly its own three events, in its own database, and the queue published each one 4 to 8 seconds after it was saved.

Not tried: receiving a webhook in ChatGPT, and polling in Claude Code. So real delivery to a client is proved only by the automated tests, which use a test subscriber, and the `webhook-id` question under Decisions is still open.

## Practice

Practice: 1 C, 2 A, 3 D, 4 C, 5 B, 6 C, 7 D, 8 D, 9 B, 10 D, 11 A, 12 B, 13 A, 14 D, 15 D

(Question 15's text in the README is about cancelling tasks, but its options are about when to send an event. I answered the question the options fit.)

## Reflection

_Draft: read it, change anything that isn't how you see it, and remove this line before you commit._

- **What I learned:** An event should be small: it says what changed and gives the ID, and a tool returns the rest with the usual checks. I also learned that saving the event in the same transaction as the order (an outbox) means an event never announces an order that was undone. The practice questions showed me two security rules I got wrong: the company is checked at every delivery, not only when the address is registered, and a signature proves who sent a webhook, while a company ID inside it proves nothing.
- **What was hard, and how I got past it:** Delivery can fail or happen twice, so I had to understand why each event has one permanent ID and why the monthly target is recorded as already reported. A test also caught a real bug: events were sorted as text, so event 10 came before event 9 and a client could have skipped one. And Claude doesn't support Events yet, so I tested with the `list_recent_events` tool in both clients.
- **What I will learn next on my own:** How to receive a real webhook in ChatGPT and poll events from Claude Code, which I didn't try in this step, and how to harden the server against attacks (step 16).
