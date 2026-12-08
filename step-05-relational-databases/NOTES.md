# Step 05 notes: from a flat spreadsheet to 3NF

## Where the data comes from

`db/migrations/0001_staging_flat_sales.sql` loads a made-up year of sales (2 December 2025 to 28 November 2026) for Stockroom's demo distributor: 533 spreadsheet rows, 234 orders, 12 shops and 16 products. It sits in the `staging` schema, a separate folder of tables for raw data that hasn't been cleaned yet. The clean tables live in `public`.

The spreadsheet has mistakes on purpose, so the anomalies have something to show (queries in `db/queries/flat-sales-anomalies.sql`):

- **Update anomaly:** Karachi Foods moved to Hyderabad, but only some rows were changed. It has 35 rows saying Hyderabad and 63 saying Karachi.
- **Insert anomaly:** a new product can't be stored until someone buys it, because `order_number` can't be empty.
- **Delete anomaly:** cancelling order 1067 deletes Rawal Mini Mart, the only record of that customer.

## 1NF: one value per cell (`0002_first_normal_form.sql`)

**Rule:** every cell holds one value, every column holds one kind of value, and a key tells every row apart.

**What broke it:**

- `product_name`, `category`, `unit_price` and `quantity` hold two values in four rows, for example `Sugar 1kg; Red Lentils 1kg` with `15; 6`.
- `unit_price` and `quantity` are text, so nothing can add them up.
- The only key is `row_no`, the spreadsheet row number, which says nothing about the sale.

**Fix:** `staging.sales_1nf` splits each two-value row into two rows. `unnest()` walks the four lists side by side, so the first product goes with the first price and quantity. Prices become `numeric(12,2)` and quantities become `integer`. The key is `(org_id, order_number, product_name)`, meaning "this product on this order, for this company".

Order 1133 listed Red Lentils twice, so the two lines are added together into one. The result is 533 rows, plus 4 from the splits, minus 1 merge, which gives **536 lines**.

From here on every row carries `org_id`, the company from step 4's sign-in. The sample data belongs to `demo-company`. The `tenant_id` domain checks every company ID the same way: letters, digits, `_` and `-` only. That's the same rule as step 4's caller check, so a `:` can never sneak into a key.

## 2NF: depend on the whole key (`0003_second_normal_form.sql`)

**Rule:** be in 1NF, and every non-key column depends on the whole key, not on part of it. This matters only when the key has several columns.

**What broke it:** the key is `(org_id, order_number, product_name)`.

- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_number` alone, so every line of an order repeats them.
- `category` depends on `product_name` alone, so every Basmati Rice line repeats `Grocery`.
- `quantity` and `unit_price` depend on the whole key, so they stay on the line.

**Fix:** three tables, each keyed by what its columns depend on: `staging.orders_2nf` (234 rows), `staging.products_2nf` (16) and `staging.order_lines_2nf` (536). The lines point at the other two with foreign keys.

**Cleaning decisions:**

- `Beverage` is a typo for `Beverages`.
- A product's list price is the price of its latest sale.

## 3NF: no facts about facts (`0004_third_normal_form.sql`)

**Rule:** be in 2NF, and no non-key column depends on another non-key column. Each fact is stored once, in the table it describes.

**What broke it:** in `orders_2nf`, `customer_email` and `customer_city` depend on `customer_name`, not on the order. That chain is `order_number → customer_name → customer_city`, and it's why Karachi Foods' city could still disagree with itself.

**Fix:** a `customers` table, and `orders.customer_id` pointing at it. Every fact now has one home:

| Table | One row is | Key | Unique |
| --- | --- | --- | --- |
| `customers` | a shop that buys from the company | `(org_id, customer_id)` | `(org_id, email)` |
| `categories` | a product category | `(org_id, category_id)` | `(org_id, name)` |
| `products` | a product the company sells | `(org_id, product_id)` | `(org_id, name)` |
| `orders` | one order from one customer on one day | `(org_id, order_id)` | `(org_id, order_number)` |
| `order_items` | one product on one order | `(org_id, order_id, product_id)` | |

`products → category` was already 3NF, because a category has no facts of its own. It still gets a table, so a category is a row that products point at: a rename is one change, and the `Beverage` typo can't come back.

**Cleaning decisions for customers:**

- Email is the one used on most rows. Lahore Mart's `buyings@` on 5 rows is a typo.
- City is the one on the latest order, so Karachi Foods is in Hyderabad.

### The company in every key (book lesson 19.7)

- Every primary key starts with `org_id`.
- Every foreign key includes it, for example `orders (org_id, customer_id) → customers (org_id, customer_id)`.

So Postgres itself refuses an order in company A that points at a customer of company B: the pair `(A, 42)` doesn't exist, even if customer 42 does in B. `test/normalized.test.ts` checks exactly that.

### Constraints

- **NOT NULL** on every column.
- **CHECK:**
  - `quantity` is between 1 and 100,000.
  - Money (the `money_pkr` domain) is never negative.
  - Names (the `short_name` domain) are trimmed and 1 to 200 characters.
  - Emails are lowercase and look like emails.
  - Order numbers use letters, digits and `-` only.
  - Order dates aren't before 2000.
- **UNIQUE:** each company has one customer per email, one category and one product per name, and one order per order number.
- **ON DELETE CASCADE** only from `orders` to `order_items`. Deleting an order deletes its lines, and nothing else cascades.

### The copy we keep on purpose: `order_items.unit_price`

It looks like the repetition we just removed, but it's a different fact:

- `products.list_price` is today's catalog price.
- `order_items.unit_price` is the price this sale was made at.

Cooking Oil went from 3,200 to 3,450 on 1 June 2026, and orders before that keep 3,200. If revenue were computed from the list price, last year's figures would change every time the catalog did.

### Check: nothing was lost

Revenue from the flat table and from `order_items` is the same, **PKR 6,571,955.00**. A test checks this on every run.

## Your own company

The sample data belongs to `demo-company`. To see it with your own signed-in account:

1. Sign in to this step's server once. That creates your company in this step's D1.
2. Find its ID: `npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"`.
3. Run `npm run seed:my-company -- <that id>`. It runs `db/seed/copy-demo-company.sql` in one transaction against `DIRECT_DATABASE_URL`, and running it twice adds nothing.

## The read-only tools

Each tool runs only fixed SQL written in `src/sales/`. The model picks a name from an enum and typed parameters, never SQL. The inputs are strict objects, so an extra field such as `sql` is refused. The company always comes from the verified token (`getCaller(ctx).orgId`), every query filters on it, and every join repeats `org_id`.

- `describe_schema`: tables, columns, keys and rules, read live from Postgres's catalog, plus each table's comment. Structure only, no rows.
- `answer_business_question`: ten named questions (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `largest_orders`, `inactive_customers`, `slow_moving_products`, `price_changes`), an optional `from`/`to` date range and a `limit` from 1 to 50.
- `compare_designs`: the same question asked of `staging.flat_sales` and of the normalized tables (`revenue_by_city`, `customer_details`, `categories`, `totals`), with every difference and the anomaly behind it.

`0005_company_on_flat_sales_and_comments.sql` gave `staging.flat_sales` an `org_id`, so `compare_designs` reads only the caller's spreadsheet too. It also added the table comments that `describe_schema` shows. The seed script copies the spreadsheet along with the normalized data.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        tenant_id org_id PK
        bigint customer_id PK
        short_name name
        text email "unique per company"
        short_name city
    }
    categories {
        tenant_id org_id PK
        bigint category_id PK
        short_name name "unique per company"
    }
    products {
        tenant_id org_id PK
        bigint product_id PK
        bigint category_id FK "(org_id, category_id)"
        short_name name "unique per company"
        money_pkr list_price "today's price"
    }
    orders {
        tenant_id org_id PK
        bigint order_id PK
        text order_number "unique per company"
        bigint customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        tenant_id org_id PK
        bigint order_id PK "FK (org_id, order_id)"
        bigint product_id PK "FK (org_id, product_id)"
        integer quantity "1 to 100000"
        money_pkr unit_price "price at sale, kept on purpose"
    }
```

## Live server

- MCP URL: https://learn-mcp-step-05.soban-mcp.workers.dev/mcp
- Neon branch: `step-05`, with migrations 0001 to 0005 applied (234 orders, revenue PKR 6,571,955.00 for `demo-company`).
- Secrets set on the Worker: `DATABASE_URL` (the pooled step-05 string) and `BETTER_AUTH_SECRET`.

### Prompts to try in Claude and ChatGPT

1. Schema: "Using the Stockroom sales server, explain how my sales data is organised: what each table holds, how the tables connect, and why order_items keeps its own unit_price."
2. Business: "What was our revenue each month, and which month was best?"
3. Business: "Who are our five best customers, and when did each last order?"
4. Business: "Which products went up in price this year, and what did we charge before and after?"
5. Anomaly: "Why did the old sales spreadsheet show Karachi Foods in two different cities? Compare it with the new design."
