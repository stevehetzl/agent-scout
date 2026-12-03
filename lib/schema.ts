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
        // recounts a list only when its counts are older than that change (lib/lists.ts)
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
            d('items_changed_at')
        ]
    },
    {
        // One thing to research. `status` is new, researching, done or failed; `answers` is JSON
        // text, field name → value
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
            d('updated_at')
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
        // the same when the login changes
        name: 'docket_users',
        columns: [n('github_id'), s('login'), d('created_at')]
    },
    {
        // A POST to a list's webhook URL that came with an Idempotency-Key, kept 24 hours so the
        // same key gets the first response back instead of adding the items again. `claim` is a
        // random value telling concurrent requests apart; `status` is 0 while the first one is
        // still being handled, then its HTTP status, with `response` its JSON body
        name: 'docket_webhook_requests',
        columns: [s('list_id'), s('key'), s('claim'), n('status'), s('response'), d('created_at')]
    }
];

/** The table names, for code that reads or writes them. */
export const TABLE = {
    lists: 'docket_lists',
    items: 'docket_items',
    findings: 'docket_findings',
    users: 'docket_users',
    webhook_requests: 'docket_webhook_requests'
} as const;
