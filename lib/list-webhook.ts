import 'server-only';
import { randomBytes } from 'node:crypto';
import {
    add_items,
    claim_webhook_request,
    drop_webhook_requests,
    finish_webhook_request,
    get_item_times,
    get_list_for_webhook,
    get_webhook_requests,
    type List,
    type WebhookRequest
} from './data.ts';
import { db, InvokeDBError, type InvokeDB } from './invokedb.ts';
import {
    hourly_room,
    IDEMPOTENCY_MS,
    idempotency_key,
    is_token_shaped,
    MAX_BODY_BYTES,
    MAX_ITEMS_PER_HOUR,
    parse_webhook_body,
    read_body,
    token_matches,
    token_from
} from './webhook.ts';

// A POST to a list's webhook URL (app/api/lists/[id]/items): checks the token, the body and the
// hourly limit, keeps Idempotency-Key promises and adds the items. The items are plain data: they
// go into the items table like typed ones, never anywhere near an instruction. The database and
// the clock are injectable so tests make no live calls.

export type WebhookResponse = {
    status: number;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
};

export type WebhookDeps = {
    db?: InvokeDB;
    now?: () => number;
    /** A random value telling concurrent requests with the same Idempotency-Key apart. */
    new_claim?: () => string;
};

/** The same answer for a wrong token, a missing one and a list that doesn't exist. */
const UNAUTHORIZED: WebhookResponse = {
    status: 401,
    body: { error: 'Unauthorized: send the token from the list page.' },
    headers: { 'www-authenticate': 'Bearer' }
};
const UNAVAILABLE: WebhookResponse = {
    status: 503,
    body: { error: 'Could not reach the database. Try again in a moment.' },
    headers: { 'retry-after': '30' }
};
const IN_PROGRESS: WebhookResponse = {
    status: 409,
    body: { error: 'A request with this Idempotency-Key is still being handled. Try again shortly.' },
    headers: { 'retry-after': '5' }
};

const error = (status: number, message: string): WebhookResponse => ({
    status,
    body: { error: message }
});

function log_failure(what: string, e: unknown) {
    // InvokeDBError messages never contain the key (lib/invokedb.ts redacts it)
    console.error(`list webhook: ${what}:`, e instanceof Error ? e.message : e);
}

/** The first response a request with the same Idempotency-Key gave, given back. */
function replay(first: WebhookRequest): WebhookResponse {
    let body: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(first.response);
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
        // A stored response that doesn't parse is still the first response: an empty body
    }
    return { status: first.status, body, headers: { 'idempotent-replayed': 'true' } };
}

/**
 * What happened to a request with an Idempotency-Key that other requests with it got to first:
 * the answer one of them saved, or 409 while none has finished.
 */
function after(others: WebhookRequest[]): WebhookResponse {
    const done = others.find(r => r.status > 0);
    return done ? replay(done) : IN_PROGRESS;
}

export async function handle_list_webhook(
    request: Request,
    list_id: string,
    deps: WebhookDeps = {}
): Promise<WebhookResponse> {
    const now = deps.now ?? Date.now;
    const new_claim = deps.new_claim ?? (() => randomBytes(16).toString('base64url'));
    const client = deps.db ?? db();

    // 1. The token, before anything is read: a malformed one never reaches the database
    const token = token_from(request.headers, new URL(request.url));
    if (!is_token_shaped(token)) return UNAUTHORIZED;
    let list: List | null;
    try {
        list = await get_list_for_webhook(list_id, client);
    } catch (e) {
        // A malformed list id can come back as a 4xx: that list doesn't exist either
        const status = e instanceof InvokeDBError ? (e.status ?? 0) : 0;
        if (status === 400 || status === 404 || status === 422) return UNAUTHORIZED;
        log_failure('read the list', e);
        return UNAVAILABLE;
    }
    // A demo list takes no items, whatever its token: refused like a wrong one
    if (!list || list.demo || !token_matches(token, list.webhook_token)) return UNAUTHORIZED;

    // 2. The request: its Idempotency-Key and its body
    const key = idempotency_key(request.headers);
    if (key && !key.ok) return error(400, key.errors.join(' '));
    const read = await read_body(request);
    if (!read.ok) return error(413, `The body is larger than ${MAX_BODY_BYTES / 1024} KB.`);
    const parsed = parse_webhook_body(read.text);
    if (!parsed.ok) return error(400, parsed.errors.join(' '));
    const inputs = parsed.value;

    try {
        // 3. A key seen in the last 24 hours gets its first response, and adds nothing
        const since = new Date(now() - IDEMPOTENCY_MS).toISOString();
        if (key) {
            const earlier = await get_webhook_requests(list, key.value, since, client);
            if (earlier.length) return after(earlier);
        }

        // 4. The hourly limit
        const room = hourly_room(await get_item_times(list, client), inputs.length, now());
        if (!room.ok) {
            return {
                status: 429,
                body: {
                    error:
                        `A list takes at most ${MAX_ITEMS_PER_HOUR} items an hour; it has had ` +
                        `${room.used} in the last hour, so ${inputs.length} more don't fit.`,
                    retry_after: room.retry_after
                },
                headers: { 'retry-after': String(room.retry_after) }
            };
        }

        // 5. Claim the key. A request goes on only if, once its claim is saved, its claim is the
        // only one with the key. Of two claims, the read after the one saved second sees the
        // other, so at most one request goes on, and no clock (the caller's or the database's)
        // decides which. Two that overlap can each see the other and both back off: both get 409
        // and drop their claims, so trying again with the key works. That is the price of never
        // adding the items twice.
        let mine: WebhookRequest | undefined;
        if (key) {
            const claim = new_claim();
            await claim_webhook_request(list, key.value, claim, new Date(now()).toISOString(), client);
            const requests = await get_webhook_requests(list, key.value, since, client);
            mine = requests.find(r => r.claim === claim);
            if (!mine) return UNAVAILABLE;
            const mine_id = mine.id;
            const others = requests.filter(r => r.id !== mine_id);
            if (others.length) {
                await drop_webhook_requests([mine_id], client);
                return after(others);
            }
        }

        // 6. Add the items
        let result: WebhookResponse;
        try {
            await add_items(list, inputs, client);
            const n = inputs.length;
            result = {
                status: 201,
                body: {
                    added: n,
                    message: `Added ${n} item${n === 1 ? '' : 's'} to "${list.name}".`
                }
            };
        } catch (e) {
            log_failure('add items', e);
            const saved = e instanceof InvokeDBError ? e.saved : 0;
            const unsure = e instanceof InvokeDBError && e.unsure;
            if (saved === 0 && !unsure) {
                // Nothing was saved: the same key may be tried again
                if (mine) await drop_webhook_requests([mine.id], client);
                return UNAVAILABLE;
            }
            // Some items were (or may have been) saved: the key keeps this answer, so trying
            // again with it adds none twice
            result = {
                status: 500,
                body: {
                    error: unsure
                        ? `Added ${saved} of ${inputs.length} items; the database didn't confirm the rest, which may have been saved anyway. Check the list before sending them again.`
                        : `Added ${saved} of ${inputs.length} items; the rest weren't saved. Send the rest again with a new Idempotency-Key.`,
                    added: saved,
                    unsure
                }
            };
        }
        if (mine) {
            try {
                await finish_webhook_request(mine.id, result.status, result.body, client);
            } catch (e) {
                // The claim stays "being handled": the same key gets 409 until it expires, which
                // never adds the items twice
                log_failure('save the idempotent response', e);
            }
        }
        return result;
    } catch (e) {
        log_failure('handle the request', e);
        return UNAVAILABLE;
    }
}
