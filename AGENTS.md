# AGENTS.md

The single source of truth for coding agents in this repo (Claude Code, Codex, Cursor and
others). `CLAUDE.md` only imports this file. Fill in the sections marked _TODO_.

## What this is

_TODO: what agent-scout is, its stack, and how its folders are laid out._

## Commands

_TODO: install, run, test, build, lint._ The agents check their work with:

npm ci, then npm run lint, npm run typecheck, npm test and npm run build

## Rules

- Never commit secrets, keys, tokens or real connection strings.
- Stay in scope: a bug or follow-up found on the way becomes a new issue, not part of the branch.
- Never weaken a check (skip a rule, delete a test) to make it pass.
- No AI attribution in commits or PRs (no `Co-Authored-By`, no "Generated with").
- _TODO: anything else every change here must respect._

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
