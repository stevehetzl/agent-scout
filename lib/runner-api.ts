import 'server-only';
import { randomUUID } from 'node:crypto';
import { allowed_logins, is_allowed, owns } from './auth.ts';
import {
    find_runner_token,
    get_item_for_research,
    get_items_with_status,
    get_runner_lists,
    get_user_login,
    touch_runner_token,
    update_item,
    type Item,
    type List,
    type RunnerToken
} from './data.ts';
import { is_row_id } from './ids.ts';
import { db, type InvokeDB } from './invokedb.ts';
import { save_outcome } from './research.ts';
import { RESEARCH_SYSTEM_PROMPT } from './research-agent.ts';
import { build_research_message } from './research-session.ts';
import {
    bearer_token,
    claim_count,
    count_request,
    hash_runner_token,
    is_stale_claim,
    looks_like_runner_token,
    MAX_RUNNER_BODY_BYTES,
    parse_result_body,
    RATE_WINDOW_MS,
    RUNNER_CLAIM_PREFIX,
    runner_outcome
} from './runner.ts';
import { read_body } from './webhook.ts';
import type { WriteBackDeps } from './write-back.ts';

// The runner API (app/api/runner/claim and app/api/runner/result): a person's runner
// (runner/docket-runner.mjs) claims `queued` items of its user's `local` lists and sends back what
// Claude Code found. The runner token says whose runner it is, and the server, never the runner,
// picks the items: only ever the token owner's. Results are saved by the same code as Anthropic's
// webhook (lib/research.ts save_outcome). Nothing here calls Anthropic. The database and the
// clock are injectable so tests make no live calls.

export type RunnerResponse = {
    status: number;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
};

export type RunnerDeps = {
    db?: InvokeDB;
    now?: () => number;
    /** Defaults to process.env (read: DOCKET_ALLOWED_LOGINS). */
    env?: Record<string, string | undefined>;
    /** How answers are written back to a watched InvokeDB table (lib/write-back.ts). */
    write_back?: Omit<WriteBackDeps, 'db'>;
};

/** The same answer for a missing, malformed, unknown or revoked token. */
const UNAUTHORIZED: RunnerResponse = {
    status: 401,
    body: { error: 'Unauthorized: send a runner token from the settings page.' },
    headers: { 'www-authenticate': 'Bearer' }
};
const UNAVAILABLE: RunnerResponse = {
    status: 503,
    body: { error: 'Could not reach the database. Try again in a moment.' },
    headers: { 'retry-after': '30' }
};
/** Someone else's item, a managed list's item and one that doesn't exist all read the same. */
const NO_SUCH_ITEM: RunnerResponse = { status: 404, body: { error: 'No such item.' } };

const error = (status: number, message: string): RunnerResponse => ({ status, body: { error: message } });

function log_failure(what: string, e: unknown) {
    // InvokeDB errors never contain a key; the runner token is never logged
    console.error(`runner api: ${what}:`, e instanceof Error ? e.message : e);
}

/**
 * The token's owner, if their login is still on DOCKET_ALLOWED_LOGINS, after counting the request
 * against its rate limit. A response (401, 429 or 503) when the request can't go on.
 */
async function authenticate(
    request: Request,
    store: InvokeDB,
    now: number,
    env: Record<string, string | undefined>
): Promise<{ ok: true; token: RunnerToken } | { ok: false; response: RunnerResponse }> {
    const sent = bearer_token(request.headers.get('authorization'));
    // A malformed token never reaches the database
    if (!sent || !looks_like_runner_token(sent)) return { ok: false, response: UNAUTHORIZED };
    let token: RunnerToken | null;
    try {
        token = await find_runner_token(hash_runner_token(sent), store);
    } catch (e) {
        log_failure('read the token', e);
        return { ok: false, response: UNAVAILABLE };
    }
    if (!token) return { ok: false, response: UNAUTHORIZED };
    // A login taken off DOCKET_ALLOWED_LOGINS is shut out here too, as require_user does for the
    // web app: its tokens stop working on the next request, and nothing is written for them
    let login: string;
    try {
        login = await get_user_login(token.user_id, store);
    } catch (e) {
        log_failure('read the user', e);
        return { ok: false, response: UNAVAILABLE };
    }
    if (!is_allowed(login, allowed_logins(env.DOCKET_ALLOWED_LOGINS))) {
        return { ok: false, response: UNAUTHORIZED };
    }
    const { allowed, next } = count_request(
        { window_at: token.rate_window_at, count: token.rate_count },
        now
    );
    try {
        await touch_runner_token(token, next, new Date(now).toISOString(), store);
    } catch (e) {
        log_failure('save the token use', e);
        return { ok: false, response: UNAVAILABLE };
    }
    if (!allowed) {
        const wait = Math.max(1, Math.ceil((Date.parse(next.window_at) + RATE_WINDOW_MS - now) / 1000));
        return {
            ok: false,
            response: {
                status: 429,
                body: { error: 'Too many requests from this runner token. Slow down.' },
                headers: { 'retry-after': String(wait) }
            }
        };
    }
    return { ok: true, token };
}

/** The request's JSON body; `{}` for an empty one. */
async function read_json(
    request: Request
): Promise<{ ok: true; value: unknown } | { ok: false; response: RunnerResponse }> {
    const read = await read_body(request, MAX_RUNNER_BODY_BYTES);
    if (!read.ok) {
        const too_large = `The body is larger than ${MAX_RUNNER_BODY_BYTES / 1024} KB.`;
        return { ok: false, response: error(413, too_large) };
    }
    if (!read.text.trim()) return { ok: true, value: {} };
    try {
        return { ok: true, value: JSON.parse(read.text) };
    } catch {
        return { ok: false, response: error(400, 'The body is not JSON.') };
    }
}

/**
 * Puts the list's items a runner claimed and never answered for STALE_CLAIM_MS back to `queued`,
 * so they're claimed again. Only items a runner claimed (never a managed session's).
 */
async function requeue_stale(list: List, store: InvokeDB, now: number): Promise<void> {
    const researching = await get_items_with_status(list, 'researching', store);
    for (const item of researching) {
        if (!item.session_id.startsWith(RUNNER_CLAIM_PREFIX)) continue;
        if (!is_stale_claim(item.claimed_at, now)) continue;
        await update_item(item, { status: 'queued', session_id: '', claimed_at: '' }, store);
    }
}

/**
 * Claims a `queued` item: writes `researching` with a claim id of its own and `claimed_at`, then
 * reads it again. Of two claims racing, only the one whose claim id is still there goes on (the
 * same read-write-read as lib/research.ts: InvokeDB has no conditional update).
 */
async function claim_item(item: Item, store: InvokeDB, now: number): Promise<boolean> {
    const claim = RUNNER_CLAIM_PREFIX + randomUUID();
    await update_item(
        item,
        { status: 'researching', session_id: claim, claimed_at: new Date(now).toISOString(), error: '' },
        store
    );
    const after = await get_item_for_research(item.id, store);
    return after?.item.status === 'researching' && after.item.session_id === claim;
}

/**
 * `POST /api/runner/claim`, body `{ "n": 1-3 }`: claims up to `n` `queued` items of the token
 * owner's `local` lists, oldest list first, and gives each with what to research it with. The
 * prompt and the system prompt are the managed agent's own (lib/research-session.ts,
 * lib/research-agent.ts), so a runner researches the same way and copies neither.
 */
export async function handle_claim(request: Request, deps: RunnerDeps = {}): Promise<RunnerResponse> {
    const now = (deps.now ?? Date.now)();
    const store = deps.db ?? db();
    const auth = await authenticate(request, store, now, deps.env ?? process.env);
    if (!auth.ok) return auth.response;
    const body = await read_json(request);
    if (!body.ok) return body.response;
    const n = claim_count(body.value);

    const items: Record<string, unknown>[] = [];
    try {
        // Only this token's user's lists: the runner never names a list or a user
        const lists = await get_runner_lists(auth.token.user_id, store);
        for (const list of lists) {
            if (items.length >= n) break;
            await requeue_stale(list, store, now);
            for (const item of await get_items_with_status(list, 'queued', store)) {
                if (items.length >= n) break;
                if (!(await claim_item(item, store, now))) continue;
                items.push({
                    item_id: item.id,
                    input: item.input,
                    brief: list.brief,
                    fields: list.fields,
                    prompt: build_research_message(item, list)
                });
            }
        }
    } catch (e) {
        log_failure('claim items', e);
        // Items claimed before the error stay `researching` and come back once their claim is stale
        if (!items.length) return UNAVAILABLE;
    }
    return {
        status: 200,
        body: { items, ...(items.length ? { system_prompt: RESEARCH_SYSTEM_PROMPT } : {}) }
    };
}

/**
 * `POST /api/runner/result`, body `{ item_id, text }` (the model's final text) or
 * `{ item_id, error }`: saves the outcome on an item the token's user's runner claimed, through the
 * same code as Anthropic's webhook. The same result sent twice saves nothing the second time.
 */
export async function handle_result(request: Request, deps: RunnerDeps = {}): Promise<RunnerResponse> {
    const now = (deps.now ?? Date.now)();
    const store = deps.db ?? db();
    const auth = await authenticate(request, store, now, deps.env ?? process.env);
    if (!auth.ok) return auth.response;
    const body = await read_json(request);
    if (!body.ok) return body.response;
    const parsed = parse_result_body(body.value);
    if (!parsed.ok) return error(400, parsed.errors.join(' '));
    if (!is_row_id(parsed.value.item_id)) return NO_SUCH_ITEM;

    try {
        const found = await get_item_for_research(parsed.value.item_id, store);
        // Another user's item, or one of a list a runner doesn't research, is refused as missing.
        // An item a runner claimed before its list was switched to `managed` (lib/runner-switch.ts)
        // still takes the result: it would stay `researching` otherwise.
        const claimed = found?.item.session_id.startsWith(RUNNER_CLAIM_PREFIX) ?? false;
        if (
            !found?.list ||
            !owns(auth.token.user_id, found.list) ||
            (found.list.runner !== 'local' && !claimed)
        ) {
            return NO_SUCH_ITEM;
        }
        const { item } = found;
        if (item.status === 'done' || item.status === 'failed') {
            return { status: 200, body: { status: 'duplicate' } };
        }
        if (item.status !== 'researching' || !item.session_id.startsWith(RUNNER_CLAIM_PREFIX)) {
            return error(409, 'The item is not claimed: its claim may have run out. It will be claimed again.');
        }
        const saved = await save_outcome(found, runner_outcome(parsed.value), '', {
            db: store,
            write_back: deps.write_back
        });
        return { status: 200, body: { status: saved } };
    } catch (e) {
        log_failure('save the result', e);
        return { status: 500, body: { error: 'Could not save the result. Send it again.' } };
    }
}
