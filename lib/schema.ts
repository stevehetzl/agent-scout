// The InvokeDB tables: the one place the schema lives. scripts/setup-tables.mjs makes them, and
// the app imports the names from here.
//
// InvokeDB's MCP server takes string, number and date columns. Relations are plain id columns
// (list_id, item_id) holding the other row's `_id`, joined by the app. JSON goes in string
// columns. Plain JavaScript syntax only (no enums): Node runs this file with its types stripped.

export type ColumnType = 'string' | 'number' | 'date';
export type Column = { name: string; type: ColumnType };
export type Table = { name: string; columns: Column[] };

const s = (name: string): Column => ({ name, type: 'string' });
const n = (name: string): Column => ({ name, type: 'number' });
const d = (name: string): Column => ({ name, type: 'date' });

export const TABLES: Table[] = [
    {
        // A list of things to research. `brief` says what to find out about each item; `fields`
        // is JSON text, [{name, type, description}] (lib/fields.ts). `user_id` is the owner's
        // docket_users `_id`: a list without one belongs to nobody. `webhook_token` is the secret in
        // the list's webhook URL (32 random bytes, base64url); empty means the URL is off.
        // `item_counts` is JSON text, status → how many items have it, as counted at `counted_at`;
        // `items_changed_at` is when an item was last added or changed status. The home page
        // recounts a list only when its counts are older than that change (lib/lists.ts).
        // `invokedb_*` is the table in the user's own InvokeDB account the list watches
        // (lib/invokedb-source.ts): its name, the columns making an item's text (JSON array), the
        // field → column mapping for writing answers back (JSON object), and the user's API key and
        // the webhook's signing secret, both encrypted (lib/crypto.ts). Empty means not watching.
        // `runner` is how its items are researched: `managed` (Managed Agents with the app's key;
        // empty means managed too) or `local` (its owner's own runner, lib/runner.ts).
        // `demo` is 1 on the demo user's lists (scripts/seed-demo.mjs): read only, and never
        // researched, searched, written back or reached by a webhook
        name: 'docket_lists',
        columns: [
            s('user_id'),
            s('name'),
            s('brief'),
            s('fields'),
            s('webhook_token'),
            d('created_at'),
            s('item_counts'),
            d('counted_at'),
            d('items_changed_at'),
            s('invokedb_table'),
            s('invokedb_input_columns'),
            s('invokedb_answer_columns'),
            s('invokedb_key'),
            s('invokedb_secret'),
            s('runner'),
            n('demo')
        ]
    },
    {
        // One thing to research. `status` is new, queued (a `local` list's item, waiting for its
        // owner's runner), researching, done or failed; `answers` is JSON text, field name → value. `source_row_id` is the `_id` of the row in the list's watched
        // InvokeDB table the item came from ('' for others); `writeback_error` says why its answers
        // couldn't be written back to that row ('' when they were, or there was nothing to write).
        // `claimed_at` is when a runner claimed it: a claim with no result for 30 minutes goes back
        // to `queued`
        name: 'docket_items',
        columns: [
            s('list_id'),
            s('input'),
            s('status'),
            s('summary'),
            s('answers'),
            s('session_id'),
            n('cost_usd'),
            s('error'),
            d('created_at'),
            d('updated_at'),
            s('source_row_id'),
            s('writeback_error'),
            d('claimed_at')
        ]
    },
    {
        // One finding about an item, with its source. `confidence` is high, medium or low
        name: 'docket_findings',
        columns: [
            s('item_id'),
            s('claim'),
            s('source_url'),
            s('source_title'),
            s('quote'),
            s('confidence'),
            d('created_at')
        ]
    },
    {
        // Someone who signed in with GitHub. `github_id` is GitHub's numeric user id, which stays
        // the same when the login changes. `demo` is 1 on the one shared demo user (See the demo,
        // made by scripts/seed-demo.mjs with github_id 0): nobody signs in as it with GitHub
        name: 'docket_users',
        columns: [n('github_id'), s('login'), d('created_at'), n('demo')]
    },
    {
        // A POST to a list's webhook URL that came with an Idempotency-Key, kept 24 hours so the
        // same key gets the first response back instead of adding the items again. `claim` is a
        // random value telling concurrent requests apart; `status` is 0 while the first one is
        // still being handled, then its HTTP status, with `response` its JSON body
        name: 'docket_webhook_requests',
        columns: [s('list_id'), s('key'), s('claim'), n('status'), s('response'), d('created_at')]
    },
    {
        // A token a user made for their runner (lib/runner.ts). Only its SHA-256 `token_hash` is
        // stored; revoking deletes the row. `rate_window_at` and `rate_count` count its requests
        // in the current minute, for the runner API's rate limit
        name: 'docket_runner_tokens',
        columns: [
            s('user_id'),
            s('name'),
            s('token_hash'),
            d('created_at'),
            d('last_used_at'),
            d('rate_window_at'),
            n('rate_count')
        ]
    },
    {
        // A search for items to add to a list (lib/discovery.ts): `request` is what to look for and
        // `count` how many. `key` is a random value in the session's metadata, so the webhook finds
        // the row even if saving `session_id` failed. `status` is finding, done, failed, added or
        // dismissed; `suggestions` is JSON text, [{name, reason, source_url}], the candidates not
        // already on the list. `cost_usd` counts toward the monthly cap like an item's
        name: 'docket_discoveries',
        columns: [
            s('list_id'),
            s('request'),
            n('count'),
            s('key'),
            s('session_id'),
            s('status'),
            s('suggestions'),
            s('error'),
            n('cost_usd'),
            d('created_at'),
            d('finished_at')
        ]
    },
    {
        // A "Research these" on a discovery (lib/discovery.ts add_suggestions): one row per
        // request, `claim` a random value. A request adds the suggestions only if, once its row is
        // saved, its claim is the only one for the discovery, so two at once never both add them.
        name: 'docket_discovery_claims',
        columns: [s('discovery_id'), s('claim'), d('created_at')]
    }
];

/** The table names, for code that reads or writes them. */
export const TABLE = {
    lists: 'docket_lists',
    items: 'docket_items',
    findings: 'docket_findings',
    users: 'docket_users',
    webhook_requests: 'docket_webhook_requests',
    runner_tokens: 'docket_runner_tokens',
    discoveries: 'docket_discoveries',
    discovery_claims: 'docket_discovery_claims'
} as const;
