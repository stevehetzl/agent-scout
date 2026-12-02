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

## Set up the research agent

The research runs on Claude Managed Agents: one agent and one cloud environment, created once
and then updated. The definition (model, system prompt, tools: web search and web fetch only) is
in `lib/research-agent.ts`; the result format is in `lib/findings.ts`.

```sh
npm run setup-agent -- --dry-run   # print what it would send; calls nothing
npm run setup-agent                # create or update (needs ANTHROPIC_API_KEY in .env.local)
```

The first run (no `SCOUT_AGENT_ID` / `SCOUT_ENVIRONMENT_ID`) creates the agent and the
environment and prints their ids: put them in `.env.local` and in the Vercel project's
environment variables. Later runs update both to the current definition (the agent gets a new
version). Run it again after changing `lib/research-agent.ts` or `lib/findings.ts`. CI never
runs it.

## Built by agents

Issues are worked by Claude through [agent-pipeline](https://github.com/stevehetzl/agent-pipeline):
queue, implement, review, merge. See [AGENTS.md](AGENTS.md).
