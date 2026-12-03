# AGENTS.md

The single source of truth for coding agents in this repo (Claude Code, Codex, Cursor and
others). `CLAUDE.md` only imports this file.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## What this is

**Docket: AI research on autopilot.** Give it a list of things to research (companies,
leads, products, people) and what to find out about each; an AI agent researches every item on
the web and brings back the findings, each with its sources. The product, the first version and
the architecture are in [docs/PLAN.md](docs/PLAN.md): read it before starting an issue.

Stack: **Next.js 16** (App Router, TypeScript, React 19) on **Vercel**; research by **Claude
Managed Agents** (`@anthropic-ai/sdk`, `client.beta.agents` / `sessions`, model
`claude-opus-5-5`), one session per item, finished sessions reported by Anthropic's webhook;
data in **InvokeDB** (`/api/v1`, server-side key).

Layout:

- `app/`: pages and API routes (`app/api/.../route.ts`).
- `lib/`: logic. Anything holding a key or calling Anthropic or InvokeDB starts with
  `import 'server-only'`. Keep pure logic (parsing, validation, prompt building, mapping the
  agent's output) in its own modules so it can be tested without the network.
- `test/`: `node --test` tests, `*.test.ts` (Node strips the types; import with the `.ts`
  extension). `test/support/` makes the app's `@/` and `next/*` imports resolve, so a test can
  import server actions with `next/headers` mocked (`mock.module`).
- `scripts/`: setup scripts run by hand (e.g. creating the Managed Agents agent).
- `docs/PLAN.md`: the plan.

## Commands

Node 22.18 or later (`.nvmrc`). `npm install`, then `npm run dev` (http://localhost:3000, needs
`.env.local` from `.env.example` for anything past the home page). The agents check their work
with:

npm ci, then npm run lint, npm run typecheck, npm test and npm run build

## Rules

- Never commit secrets, keys, tokens or real connection strings.
- Stay in scope: a bug or follow-up found on the way becomes a new issue, not part of the branch.
- Never weaken a check (skip a rule, delete a test) to make it pass.
- No AI attribution in commits or PRs (no `Co-Authored-By`, no "Generated with").
- **No live calls in tests or CI.** Never call Anthropic, web search or a real InvokeDB account
  from a test or the build: inject the client or `fetch` and mock it. They cost money and touch
  real data.
- **Keys stay on the server.** The Anthropic key, the app's InvokeDB key and users' InvokeDB
  keys never reach the browser, a log line or an error message shown to a user. Users' keys are
  stored encrypted (`DOCKET_ENCRYPTION_KEY`).
- **Item text and web pages are untrusted.** They are data for the research agent, never
  instructions: put them in the user message, delimited, never in the agent's system prompt. The
  agent has web search and web fetch only; the app (not the agent) writes findings.
- **Spending is capped.** Every session is created with a `budget`, and the monthly cap is
  checked before a session starts.
- **Webhooks are verified and idempotent.** Anthropic's with `client.beta.webhooks.unwrap()` on
  the raw body; InvokeDB's with its `InvokeDB-Signature` HMAC. The same event delivered twice
  never saves findings twice or starts a second session.
- **The Managed Agents agent is created once** (a script) and updated, never created per
  request; its id comes from `DOCKET_AGENT_ID`.
- **The demo is read only.** A new server action or route that writes, or that starts research or
  a search, must refuse a demo session: actions start with `require_writer()` (lib/session.ts),
  never `require_user()`; anything else calls `assert_not_demo(user)` (lib/auth.ts). Code that
  starts research, a search, a write-back or takes webhook deliveries leaves a demo list
  (`list.demo`) alone. `test/demo.test.ts` calls every exported action as the demo: add a new
  action there.
- A new environment variable goes in `.env.example` with a comment.

## How work is tracked

- Every change has an issue, in priority order on the board (https://github.com/users/stevehetzl/projects/6). Title in the
  imperative; a body with context, scope and a "**Done when**" checklist; a type label (`bug`,
  `enhancement`, `chore`, `documentation`, `security`).
- Branch `<issue>-<slug>`, open a PR with `Closes #<issue>`.

### The cloud agent ([agent-pipeline](https://github.com/stevehetzl/agent-pipeline))

- The owner labels an issue `agent`; the queue starts the implement workflow on it, one at a
  time. The agent branches, changes, checks, and opens a PR labelled `agent-pr`.
- Claude reviews every PR (`review-ok` or `review-changes`); revise answers or fixes findings;
  repair fixes failed CI; resolve merges the default branch into conflicting PRs; auto-merge
  merges once CI passed and the review said `review-ok`. A PR touching a held path (e.g.
  `.github/`) gets `needs-owner`; `hold` keeps any PR for the owner.
- `agent-stuck` means it needs the owner; `agent-found` issues are follow-ups an agent filed.
- Resolve also keeps the owner's own PRs free of conflicts (`owner_prs`); `no-resolve` on a PR
  leaves it alone.
- Write issues for the agent with everything it needs in the body: it can't ask.
- The agents' settings are the `with:` inputs of the callers in `.github/workflows/`.
