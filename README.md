# Docket

**AI research on autopilot: give it a list of things to research, and it brings back the findings.**

Describe what to look for ("low-profile 75% mechanical keyboards under $200") and an agent finds
the candidates on the web, or bring your own list (companies, leads, products, people); then say
what you want to know about each. An AI agent researches every item on the web and brings back
the findings, each with its sources. Items can also be added by hand, by a webhook, or as rows of
an InvokeDB table the list watches.

Live at **https://docket.stevehetzel.com** (invite only, sign in with GitHub, or press **See the
demo** for sample lists, read only, no sign-in). The plan is in
[docs/PLAN.md](docs/PLAN.md) and the work is on the
[board](https://github.com/users/stevehetzl/projects/6).

![A list in Docket: its brief and fields, then each item with its status and summary](docs/screenshots/list.png)

Each item gets a summary, an answer per field, and the findings behind them, every finding with
its source, a quote and how sure the agent is:

![A researched item: summary, answers and findings with sources](docs/screenshots/item.png)

<details>
<summary>More screenshots: your lists, signing in, the demo</summary>

![Your lists, each with its progress, and the form for a new list](docs/screenshots/lists.png)

![Sign in with GitHub, or see the demo](docs/screenshots/signin.png)

![The demo: a sample list with items in every state, read only, under the demo bar](docs/screenshots/demo.png)

</details>

_The screenshots show sample data._

## How it works

- **Next.js 16 on Vercel.** Lists, items and findings live in
  [InvokeDB](https://invokedb.com) through its API.
- **Research runs on Claude Managed Agents** (`claude-opus-5-5`): one session per item, with
  only web search and web fetch, and a dollar budget per item plus a monthly cap. The app starts
  a session and returns; Anthropic's webhook says when it's done, and the app (not the agent)
  saves the structured result.
- **Item text and web pages are treated as data, never instructions,** and keys never leave
  the server.

## Run it

Node 22.18 or later.

```sh
npm install
cp .env.example .env.local   # fill in the keys
npm run dev                  # http://localhost:3000
```

Checks: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`.

## Set up the database tables

The app keeps its lists, items, findings and users in InvokeDB (tables `docket_lists`,
`docket_items`, `docket_findings`, `docket_users`, `docket_webhook_requests`,
`docket_runner_tokens`, `docket_discoveries`, `docket_discovery_claims`, defined in
[lib/schema.ts](lib/schema.ts)). Make them once, and again after
the schema gains a column, with a read-write `INVOKEDB_API_KEY` in `.env.local`:

```sh
node scripts/setup-tables.mjs --dry-run   # print what it would create or add
node scripts/setup-tables.mjs             # create missing tables and columns
```

It is idempotent: it only adds what's missing, never drops or changes a column, and reports a
column whose type differs from the schema (exit code 1).

## Find items

A list can start from a topic instead of items. On the list's page, under **Find items**, say what
to look for (e.g. "low-profile 75% mechanical keyboards under $200, available in the US") and how
many (default 8, at most 20); the new-list form takes the same as an optional field, so a list can
be made from a topic in one step.

That starts one session of a second agent, **Docket finder** (`DOCKET_FINDER_AGENT_ID`, same model,
environment and tools as the researcher: web search and web fetch only), and returns at once. The
finder looks for real, distinct, current candidates and finishes with a JSON object (the schema is
`DISCOVERY_RESULT_SCHEMA` in `lib/findings.ts`): for each, a short name (what becomes the item's
text), a one-line reason and a source URL. It's told never to invent one and to skip anything it
can't confirm. The request and the names of the list's items go in the user message, delimited, as
data.

When Anthropic's webhook reports the session finished (the same endpoint as research; the app tells
a discovery from research by the session's id, saved in `docket_discoveries`), the candidates
appear on the list's page as **suggestions**, each with its reason, its source and a ticked
checkbox. **Research these** adds the ticked ones as items and starts their research; nothing is
researched before that, so a wrong candidate costs nothing, and the page shows what researching the
ticked ones may cost. **Dismiss them all** puts them away.

- A candidate whose name matches an item already on the list (case-insensitive) is never
  suggested or added. **Find more** with the same request tells the finder what's on the list, so
  it doesn't suggest them again.
- Each search has a budget of `DOCKET_DISCOVERY_BUDGET_USD` dollars (default 1.00) and counts
  toward `DOCKET_MONTHLY_CAP_USD` like research: a search won't start if its full budget wouldn't
  fit, and a running search reserves it. One search runs per list at a time.
- A search that fails says why on the list's page, with a link to its session in the Console.
- A repeated webhook delivery never adds suggestions twice, and pressing Research these twice
  never adds items twice.

## Add items from anywhere

Each list has its own webhook URL, shown on its page with a curl example and a button that
rotates its token. POST JSON `{ "input": "..." }` or `{ "items": ["...", ...] }` (at most 50 items
of 1–2000 characters, a body of at most 64 KB) with the token in the `token` query parameter or
an `Authorization: Bearer` header. A wrong or missing token is 401, a body too big 413, more than
100 items in the last hour 429 (with `Retry-After`). An `Idempotency-Key` header makes retries
safe: the same key on the same list within 24 hours gets the first response back and adds
nothing. Lists made before the URL existed get one with "Make a webhook URL" on their page.

## Watch an InvokeDB table

A list can watch a table in the user's own InvokeDB account: each row added there becomes an
item and is researched, and when it's done the answers of the mapped fields are written back into
that row (`PUT /api/v1/update` with the user's key). Set it up on the list's page, under "Watch an
InvokeDB table":

1. Fill in the table name, the column(s) that make the item text, optionally `field | column`
   lines for writing answers back, and an InvokeDB API key that can read and write the table. The
   key is tried on the table before it's saved.
2. In InvokeDB, open the table → **Webhooks** and add one with the URL shown
   (`https://<host>/api/lists/<id>/invokedb`) and the event **row created**. Docket can't make it:
   InvokeDB's webhook settings take a signed-in user, not an API key.
3. Paste that webhook's signing secret into the form and save.

The key and the secret are stored encrypted (AES-256-GCM with `DOCKET_ENCRYPTION_KEY`) and never
sent back to the browser: the form only says they're set, and an empty box keeps them. Every
delivery is checked against its `InvokeDB-Signature` (HMAC-SHA256, refused if more than 5 minutes
off); `ping` and other events are answered 200 and ignored. A row that is already an item is never
added twice, so InvokeDB delivering the same event again is safe. A failed write-back is shown on
the item's page and doesn't fail the item.

## Set up sign-in

People sign in with GitHub, and each list belongs to the user who made it: nobody else can see
or change it. Only the GitHub logins in `DOCKET_ALLOWED_LOGINS` get in; anyone else sees "not
invited yet". It is empty by default, so a fresh deploy lets nobody in.

1. Create a GitHub OAuth app: GitHub → Settings → Developer settings → OAuth Apps → New OAuth
   App (https://github.com/settings/developers).
   - Homepage URL: the app's URL, e.g. `https://docket.example.com`.
   - Authorization callback URL: the app's URL + `/auth/callback`, e.g.
     `https://docket.example.com/auth/callback`. For local development make a second OAuth
     app with `http://localhost:3000/auth/callback`.
2. Put its Client ID in `GITHUB_CLIENT_ID` and a new client secret in `GITHUB_CLIENT_SECRET`.
3. Set `DOCKET_SESSION_SECRET` to a random string of 32 characters or more
   (`openssl rand -base64 32`). It signs the session cookie; changing it signs everyone out.
4. Set `DOCKET_ALLOWED_LOGINS` to the GitHub logins allowed in, comma-separated. Taking a login off
   shuts it out on its next request.

The app asks GitHub for no scopes (the public profile only) and doesn't keep GitHub's token: it
stores the user's GitHub id and login in `docket_users`, and keeps them signed in for 7 days with
a signed, http-only, `SameSite=Lax` cookie. Lists made before sign-in existed have no owner, so
nobody sees them; to keep one, set its `user_id` in InvokeDB to the owner's `docket_users` `_id`.

## The demo

**See the demo** on the sign-in page opens Docket without GitHub: it starts a session for one
shared demo user (a `docket_users` row with `demo` 1), not checked against
`DOCKET_ALLOWED_LOGINS`, and shows its sample lists, items and findings. Everything in it is read
only:

- Every server action that writes or starts research or a search refuses a demo session on the
  server (`require_writer()` in `lib/session.ts`, which calls `assert_not_demo` in `lib/auth.ts`),
  and the pages hide those controls and show a "Demo: read only" bar.
- The demo lists (`demo` 1) are never researched, searched or written back, and their webhook URL
  and InvokeDB watch refuse deliveries, whatever their items' statuses.

Make or reset it with the app's read-write `INVOKEDB_API_KEY` in `.env.local`, after
`npm run setup-tables` (which adds the `demo` columns):

```sh
npm run seed-demo -- --dry-run   # check the data and print what it would write
npm run seed-demo                # make the demo user if needed, and reset its lists to the data
```

The data is fixed, written by hand in [scripts/demo-data.json](scripts/demo-data.json) (fictional
companies, products and venues, with sources on the reserved `.example` domain), never produced
by research. Rerunning the script deletes the demo user's lists and writes them again; nothing
else is touched. Until it has run, See the demo says the demo isn't available.

## Set up the research agent

The research runs on Claude Managed Agents: two agents (the researcher and the finder, which
suggests items for a list) and one cloud environment, created once and then updated. The
definitions (model, system prompt, tools: web search and web fetch only) are in
`lib/research-agent.ts`; the result formats are in `lib/findings.ts`.

```sh
npm run setup-agent -- --dry-run   # print what it would send; calls nothing
npm run setup-agent                # create or update (needs ANTHROPIC_API_KEY in .env.local)
```

The first run (no `DOCKET_AGENT_ID` / `DOCKET_FINDER_AGENT_ID` / `DOCKET_ENVIRONMENT_ID`) creates
the agents and the environment and prints their ids: put them in `.env.local` and in the Vercel
project's environment variables. (An existing setup gets the finder the same way: the next run
creates it, since it has no id yet.) Later runs update both to the current definition (the agent gets a new
version). Run it again after changing `lib/research-agent.ts` or `lib/findings.ts`. CI never
runs it.

## Research and the webhook

Adding items to a list starts a research session for each new one (at most 10 per request; the
rest stay `new` and the list page's **Research** button starts the next 10). Each session has a
budget of `DOCKET_ITEM_BUDGET_USD` dollars at list price (default 1.00), and no session starts once
this month's research (the costs of finished items plus a full budget for each one still running)
would pass `DOCKET_MONTHLY_CAP_USD` (default 50). The app returns at once:
Anthropic's webhook says when a session is done, and the app saves the summary, the answers and
the findings (`done`), or the reason it didn't work (`failed`, with a link to the session in the
Console).

Register the webhook once per deployment:

1. In the Console, **Manage → Webhooks → Add endpoint**, in the Docket workspace.
2. URL: `https://<host>/api/anthropic/webhook`.
3. Event: `session.status_idled` (add `session.status_terminated` too, so a session that ends
   with an error marks its item `failed` rather than leaving it `researching`).
4. Copy the signing secret (`whsec_...`) into `ANTHROPIC_WEBHOOK_SIGNING_KEY` (in `.env.local`
   and the Vercel project) and redeploy.

Every delivery is verified with its signature; one with a bad signature gets a 400. A delivery
for an item that is already `done` or `failed` changes nothing, so a repeated event never saves
findings twice. Local development can't receive the webhook unless the dev server is reachable
from the internet (a tunnel); without it, items stay `researching`.

Only the lists of the GitHub logins in `DOCKET_MANAGED_LOGINS` (comma-separated; empty means
nobody) are researched this way, with the app's API key, and only they can use Find items (its
search runs on the same key). Everyone else's lists are researched by their own runner (below),
and they add items themselves: one person's key or subscription never researches another
person's items.

## Run research on your own machine

A list can be researched by a **runner** instead: a small program on your own machine
([runner/docket-runner.mjs](runner/docket-runner.mjs), plain Node 22, no npm packages) that
researches your items with headless [Claude Code](https://code.claude.com) signed in to **your
own Claude subscription**. No API key is billed. Each person's runner uses their own subscription
for their own research only: the server gives a runner only the items of the lists of the user
its token belongs to.

1. **Make the list a runner list.** Lists of users not in `DOCKET_MANAGED_LOGINS` always are;
   if you're in it, choose "Your own runner" when you make the list. Its new items are `queued`
   until your runner claims them.
2. **Install Claude Code and sign in** on the machine: install it
   (`curl -fsSL https://claude.ai/install.sh | bash`, or see the docs), then run
   `claude setup-token`. It signs in with your Claude subscription and prints a long-lived token:
   set it as `CLAUDE_CODE_OAUTH_TOKEN` for the runner. Don't set `ANTHROPIC_API_KEY` (the runner
   drops it anyway, so a run never bills an API key).
3. **Make a runner token** in the app: **Settings → Make a runner token**. It's shown once; copy
   it. Revoke it there when the machine no longer runs a runner.
4. **Run the runner:**

   ```sh
   DOCKET_URL=https://docket.stevehetzel.com \
   DOCKET_RUNNER_TOKEN=dkr_... \
   CLAUDE_CODE_OAUTH_TOKEN=... \
   node runner/docket-runner.mjs
   ```

   It's a single file: copy it anywhere. It asks for one item at a time (every 30 seconds,
   waiting up to 5 minutes between asks while there's nothing to do), researches it and sends
   back the result, at most `DOCKET_RUNNER_MAX_PER_DAY` items a day (default 50, counted in
   `~/.docket-runner.json`). An item it claims and doesn't answer within 30 minutes goes back to
   `queued`.

   To keep it running (and start it on boot) with [pm2](https://pm2.keymetrics.io):

   ```sh
   DOCKET_URL=https://docket.stevehetzel.com DOCKET_RUNNER_TOKEN=dkr_... \
   CLAUDE_CODE_OAUTH_TOKEN=... pm2 start runner/docket-runner.mjs --name docket-runner
   pm2 save && pm2 startup
   ```

**Item text and web pages can contain prompt injection, and this runs on a real machine.** So
every run of Claude Code has only the WebSearch and WebFetch tools (no shell, no file reads or
writes, no MCP servers), loads no settings, hooks, plugins, skills or `CLAUDE.md` from the
machine, runs in a new empty temporary directory that is removed afterwards, and has a turn limit
and a 20-minute time limit; the runner token and any API key are kept out of its environment.
The flags are listed in `claude_args` in the runner. Even so, **run the runner as a separate
macOS or Linux user with no access to your files** (e.g. `sudo useradd -m docket-runner` on
Linux, or a new standard user in macOS System Settings), and sign in to Claude Code as that user.

## Built by agents

Issues are worked by Claude through [agent-pipeline](https://github.com/stevehetzl/agent-pipeline):
queue, implement, review, merge. See [AGENTS.md](AGENTS.md).
