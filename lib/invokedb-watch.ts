import 'server-only';
import { decrypt } from './crypto.ts';
import { add_source_items, get_list_for_webhook, type List } from './data.ts';
import { db, InvokeDBError, type InvokeDB } from './invokedb.ts';
import { parse_delivery, row_input, verify_signature } from './invokedb-source.ts';
import { start_next_batch } from './research.ts';

// A delivery of InvokeDB's row webhook for a list watching a table in the user's own account
// (app/api/lists/[id]/invokedb). It's verified with the `InvokeDB-Signature` HMAC and the secret
// the user pasted (stored encrypted) before anything in it is read. A `row.created` delivery adds
// one item per row and starts their research; every other event is answered 200 and ignored.
// Rows are plain data (the item text), never instructions. InvokeDB delivers again after a non-2xx
// answer, so adding is idempotent on the row `_id` (and so on the delivery). Everything that
// reaches the network is injectable, so tests make no live calls.

export type InvokeDBWebhookResponse = { status: number; body: Record<string, unknown> };

export type InvokeDBWebhookDeps = {
    db?: InvokeDB;
    now?: () => number;
    /** The key DOCKET_ENCRYPTION_KEY holds; defaults to the environment's. */
    encryption_key?: Buffer;
    /** Starts research on the list's new items; defaults to start_next_batch. */
    start?: (list: List) => Promise<{ started: number }>;
};

const UNAUTHORIZED: InvokeDBWebhookResponse = { status: 401, body: { error: 'Unauthorized.' } };
const UNAVAILABLE: InvokeDBWebhookResponse = {
    status: 503,
    body: { error: 'Could not reach the database. Deliver it again later.' }
};

function log_failure(what: string, e: unknown) {
    // InvokeDBError messages never contain a key (lib/invokedb.ts redacts it)
    console.error(`invokedb webhook: ${what}:`, e instanceof Error ? e.message : e);
}

export async function handle_invokedb_webhook(
    body: string,
    headers: Headers,
    list_id: string,
    deps: InvokeDBWebhookDeps = {}
): Promise<InvokeDBWebhookResponse> {
    const now = deps.now ?? Date.now;
    const client = deps.db ?? db();

    // 1. The list and its secret. A list that doesn't exist or watches nothing gets the same 401
    // as a bad signature
    const signature = headers.get('invokedb-signature');
    if (!signature) return UNAUTHORIZED;
    let list: List | null;
    try {
        list = await get_list_for_webhook(list_id, client);
    } catch (e) {
        const status = e instanceof InvokeDBError ? (e.status ?? 0) : 0;
        if (status === 400 || status === 404 || status === 422) return UNAUTHORIZED;
        log_failure('read the list', e);
        return UNAVAILABLE;
    }
    const source = list?.source;
    // A demo list never watches a table: refused like one that doesn't exist
    if (!list || list.demo || !source?.secret) return UNAUTHORIZED;
    let secret: string;
    try {
        secret = deps.encryption_key ? decrypt(source.secret, deps.encryption_key) : decrypt(source.secret);
    } catch (e) {
        log_failure(`read the webhook secret of list ${list.id}`, e);
        return { status: 500, body: { error: 'The webhook secret could not be read.' } };
    }

    // 2. The signature, on the raw body, before the body is read
    const check = verify_signature(body, signature, secret, now());
    if (!check.ok) {
        return check.reason === 'stale'
            ? { status: 401, body: { error: 'The signature is too old (or from the future).' } }
            : UNAUTHORIZED;
    }

    // 3. The delivery
    const parsed = parse_delivery(body);
    if (!parsed.ok) return { status: 400, body: { error: parsed.errors.join(' ') } };
    const delivery = parsed.value;
    if (delivery.event !== 'row.created') return { status: 200, body: { ignored: delivery.event } };
    if (delivery.table && delivery.table.name !== source.table) {
        return { status: 200, body: { ignored: 'another table' } };
    }
    const rows = delivery.rows.map(row => ({ row_id: row._id, input: row_input(row, source.input_columns) }));
    const usable = rows.filter(r => r.input);

    // 4. The items, then their research
    let added: number;
    try {
        added = await add_source_items(list, usable, client);
    } catch (e) {
        log_failure(`add items to list ${list.id} (delivery ${delivery.id})`, e);
        return UNAVAILABLE;
    }
    // Also on a delivery that added nothing new: an earlier try may have saved the items and
    // failed before starting them. start_next_batch never starts an item twice (it claims each)
    let started = 0;
    if (usable.length > 0) {
        try {
            const start = deps.start ?? (l => start_next_batch(l, { db: client }));
            ({ started } = await start(list));
        } catch (e) {
            // The items are saved: they wait as `new` for the Research button
            log_failure(`start research on list ${list.id}`, e);
        }
    }
    return { status: 200, body: { added, skipped: rows.length - usable.length, started } };
}
