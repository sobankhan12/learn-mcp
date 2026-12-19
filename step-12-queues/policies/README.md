# Sample sales policies (step 8)

Two sets of short sales policies, written as numbered rules, so search by meaning has something real to find and cite.

| Set | For | Discount a rep may give alone |
| --- | --- | --- |
| `standard/` | `demo-company` and any shared-tier company you load it for | up to 10% |
| `enterprise/` | the enterprise (dedicated-tier) company | up to 15% |

Each file is one document: the first line is `# Title`, and each rule is a line starting `1. `, `2. ` and so on (an indented line continues the rule above). The file name, without `.md`, is the document's ID in citations (`discounts`, `returns`, `credit-terms`), and a passage's line is the line its rule starts on.

Load a set into a company with `npm run embed` (see `scripts/embed.ts`).
