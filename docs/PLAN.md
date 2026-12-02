# agent-scout: the plan

**AI research on autopilot: give it a list of things to research, and it brings back the findings.**

## The product

1. **A list.** Things to research: companies, leads, products, people. Typed or pasted in the
   app, POSTed to the list's webhook URL, or added as rows to an InvokeDB table the list watches.
2. **Questions.** Each list has a research brief: what to find out about every item (e.g. "what
   they do, size, funding, tech stack, recent news"), optionally as named fields with a type
   (text, number, yes/no, date, URL).
3. **Research.** When an item arrives, an agent researches it on the web on its own.
4. **Findings.** Each item gets a short summary, an answer per field, and the findings behind
   them, every finding with its source links and a quote. Short answers can be written back to
   the source (the InvokeDB row's columns). The app shows a feed of items as they're researched
   and a page per item. Optionally a notification when an item is done.

## The first version (in order; each is an issue on the board)

1. Lists and items stored in InvokeDB, a home page listing them, and a page per list (add
   items by hand or by pasting lines).
2. The research agent: a Managed Agents agent with web search and web fetch, set up by a script,
   and a server-side function that starts one session per item with a dollar budget.
3. Results: the agent's findings come back as structured output (summary, field answers,
   findings with sources) and are saved; the item page shows them.
4. Session completion by Anthropic's webhook, so no request waits on research.
5. Spending caps: per item (the session budget) and per month (checked before a session starts).
6. A webhook URL per list to add items from anywhere.
7. Sign-in (GitHub), so lists belong to a user.
8. Watching an InvokeDB table: the user's key, stored encrypted, and InvokeDB's row webhook
   (`InvokeDB-Signature` HMAC) adding items; writing short answers back to the row.

Later: scheduled re-research ("tell me when this changes"), CSV export, notifications, and
evals in agent-console that check findings against their sources.

## Architecture

- **Next.js 16 on Vercel** (Hobby). Pages, the API routes for the webhooks, and server-only
  modules for every key. No server of our own.
- **Claude Managed Agents** (beta) runs the research. One agent, created once by a script and
  updated, never re-created; one session per item. Anthropic hosts the agent loop and its web
  tools, so research that takes minutes never runs inside a Vercel function: the app starts a
  session and returns, and Anthropic's webhook (`session.status_idled`, verified with
  `client.beta.webhooks.unwrap()`) says when it's done. The session's `budget` is the hard cap per
  item. Model: `claude-opus-5-5`.
- **InvokeDB** is the database: the app's own account holds the tables (`lists`, `items`,
  `findings`, `runs`, `users`), through its `/api/v1` with a server-side key. A user's own
  InvokeDB can also be a source and destination (item 8). Gaps in InvokeDB become issues in
  [invoke-db](https://github.com/stevehetzl/invoke-db).
- **Untrusted input.** Items arrive from webhooks and web pages are written by anyone: both are
  data for the agent, never instructions. The agent has only web search and web fetch; it can't
  write anywhere. The app, not the agent, saves the findings.

## Accounts the owner sets up

- An Anthropic Console workspace for agent-scout with its own API key and a monthly spend
  limit, and the webhook endpoint in Console → Manage → Webhooks.
- An InvokeDB API key for the app's tables.
- The Vercel project (Hobby, "Continue with GitHub"), with the variables in `.env.example`.
