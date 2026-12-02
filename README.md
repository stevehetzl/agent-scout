# agent-scout

**AI research on autopilot: give it a list of things to research, and it brings back the findings.**

Give it a list (companies, leads, products, people) and say what you want to know about each.
An AI agent researches every item on the web and brings back the findings, each with its
sources. Items can be added by hand, by a webhook, or from an InvokeDB table it watches.

Under construction: the plan is in [docs/PLAN.md](docs/PLAN.md) and the work is on the
[board](https://github.com/users/stevehetzl/projects/6).

## Run it

Node 22.18 or later.

```sh
npm install
cp .env.example .env.local   # fill in the keys
npm run dev                  # http://localhost:3000
```

Checks: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`.

### The database tables

The app keeps its lists, items and findings in InvokeDB (tables `scout_lists`, `scout_items`,
`scout_findings`, defined in [lib/schema.ts](lib/schema.ts)). Make them once, and again after
the schema gains a column, with a read-write `INVOKEDB_API_KEY` in `.env.local`:

```sh
node scripts/setup-tables.mjs --dry-run   # print what it would create or add
node scripts/setup-tables.mjs             # create missing tables and columns
```

It is idempotent: it only adds what's missing, never drops or changes a column, and reports a
column whose type differs from the schema (exit code 1).

## Built by agents

Issues are worked by Claude through [agent-pipeline](https://github.com/stevehetzl/agent-pipeline):
queue, implement, review, merge. See [AGENTS.md](AGENTS.md).
