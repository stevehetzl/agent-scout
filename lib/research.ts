import 'server-only';
import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import {
    get_item_for_research,
    get_new_items,
    get_spend_rows,
    get_user_login,
    replace_findings,
    update_item,
    type Item,
    type List
} from './data.ts';
import { db, type InvokeDB } from './invokedb.ts';
import {
    add_costs,
    budget_usd,
    build_research_message,
    MAX_STARTS_PER_REQUEST,
    month_spend_usd,
    monthly_cap_usd,
    OUTCOME_EVENT_TYPES,
    session_budget,
    starts_within_cap,
    session_outcome,
    type Outcome,
    type SessionEvent,
    type SessionInfo
} from './research-session.ts';
import { can_use_managed } from './runner.ts';
import { write_back, type WriteBackDeps } from './write-back.ts';

// Researching items on Claude Managed Agents. start_research starts one session per item and
// returns at once; Anthropic's webhook (app/api/anthropic/webhook) calls handle_webhook when a
// session goes idle, and the app (never the agent) saves what it found. No request waits on
// research. The Anthropic client and the database are injectable so tests make no live calls.

/** The parts of the Anthropic client research uses. */
export interface ResearchClient {
    beta: {
        sessions: {
            create(params: Anthropic.Beta.Sessions.SessionCreateParams): PromiseLike<{ id: string }>;
            retrieve(id: string): PromiseLike<SessionInfo>;
            events: {
                list(
                    id: string,
                    params: { types: (typeof OUTCOME_EVENT_TYPES)[number][]; order: 'asc' }
                ): AsyncIterable<SessionEvent>;
            };
        };
        webhooks: {
            unwrap(body: string, options: { headers: Record<string, string>; key?: string }): unknown;
        };
    };
}

export type ResearchDeps = {
    client?: ResearchClient;
    db?: InvokeDB;
    /** Defaults to process.env. */
    env?: Record<string, string | undefined>;
    /** How answers are written back to a watched InvokeDB table (lib/write-back.ts). */
    write_back?: Omit<WriteBackDeps, 'db'>;
};

let shared: Anthropic | undefined;

/** The app's Anthropic client, made on first use (so the build never needs the key). */
function anthropic(): ResearchClient {
    shared ??= new Anthropic();
    return shared;
}

function deps(given: ResearchDeps) {
    return {
        client: given.client ?? anthropic(),
        db: given.db ?? db(),
        env: given.env ?? process.env
    };
}
function why(e: unknown): string {
    // Anthropic and InvokeDB errors never contain a key
    return e instanceof Error ? e.message : String(e);
}

/**
 * What an item's session_id holds between being claimed and its session being made. The webhook
 * treats it like no session id at all (the session may have started and failed to save its id).
 */
export const CLAIM_PREFIX = 'claim:';

/**
 * Claims a `new` item for one request: reads it, writes `researching` with a claim token of its
 * own, and reads it again. Two requests that both get here write in turn, and only the one whose
 * token is still there goes on. InvokeDB has no conditional update, so this narrows the window for
 * a double start to two requests reading and writing within the same moment; it can't close it.
 */
async function claim(item_id: string, db: InvokeDB): Promise<Item | null> {
    const before = await get_item_for_research(item_id, db);
    if (!before || before.item.status !== 'new') return null;
    const token = CLAIM_PREFIX + randomUUID();
    await update_item(before.item, { status: 'researching', session_id: token, error: '' }, db);
    const after = await get_item_for_research(item_id, db);
    return after?.item.status === 'researching' && after.item.session_id === token
        ? before.item
        : null;
}

/**
 * Starts researching one item of `list`: a session on DOCKET_AGENT_ID / DOCKET_ENVIRONMENT_ID with a
 * budget, the item's id in its metadata and one user message (the item text delimited, as data).
 * The item is claimed (`researching`) before the session is made, so a second request doesn't
 * start it too; if the session can't be made it goes back to `new` with the reason. True if
 * started. The monthly cap is start_next_batch's: call that, not this, to start research.
 */
export async function start_research(
    item: Pick<Item, 'id' | 'input'>,
    list: Pick<List, 'brief' | 'fields'>,
    given: ResearchDeps = {}
): Promise<boolean> {
    const { client, db, env } = deps(given);
    const agent = env.DOCKET_AGENT_ID?.trim();
    const environment_id = env.DOCKET_ENVIRONMENT_ID?.trim();
    if (!agent || !environment_id) {
        console.error('research: DOCKET_AGENT_ID or DOCKET_ENVIRONMENT_ID is not set');
        return false;
    }
    const budget = session_budget(env.DOCKET_ITEM_BUDGET_USD);

    const claimed = await claim(item.id, db);
    if (!claimed) return false; // another request has it
    let session_id: string;
    try {
        const session = await client.beta.sessions.create({
            agent,
            environment_id,
            budget,
            metadata: { item_id: item.id },
            initial_events: [
                {
                    type: 'user.message',
                    content: [{ type: 'text', text: build_research_message(item, list) }]
                }
            ]
        });
        session_id = session.id;
    } catch (e) {
        console.error(`research: starting item ${item.id}:`, why(e));
        await update_item(
            claimed,
            { status: 'new', error: 'The research could not be started. Try again in a moment.' },
            db
        );
        return false;
    }
    try {
        await update_item(claimed, { session_id }, db);
    } catch (e) {
        // The session runs anyway and the webhook finds the item by the session's metadata
        console.error(`research: saving session ${session_id} on item ${item.id}:`, why(e));
    }
    return true;
}

/**
 * Starts the next of a list's `new` items, oldest first, at most MAX_STARTS_PER_REQUEST, and only
 * as many as fit under the monthly cap (DOCKET_MONTHLY_CAP_USD): this month's costs plus a full
 * budget for every session still running and every one about to start. Returns how many started,
 * how many are still waiting after them, and whether the cap held any back. Only a `managed` list
 * whose owner's login is in DOCKET_MANAGED_LOGINS starts anything (`not_allowed` otherwise): one
 * person's key never researches another person's items.
 */
export async function start_next_batch(
    list: Pick<List, 'id' | 'user_id' | 'runner' | 'brief' | 'fields'>,
    given: ResearchDeps = {}
): Promise<{ started: number; waiting: number; capped: boolean; not_allowed?: boolean }> {
    // A `local` list's items wait for its owner's runner: nothing here calls Anthropic for them
    if (list.runner === 'local') return { started: 0, waiting: 0, capped: false };
    // The app's key researches only the lists of the logins in DOCKET_MANAGED_LOGINS
    const env = given.env ?? process.env;
    const store = given.db ?? db();
    const login = await get_user_login(list.user_id, store);
    if (!can_use_managed(login, env.DOCKET_MANAGED_LOGINS)) {
        const waiting = (await get_new_items(list, MAX_STARTS_PER_REQUEST + 1, store)).length;
        if (waiting) {
            console.error(
                `research: list ${list.id}'s owner is not in DOCKET_MANAGED_LOGINS; starting nothing`
            );
        }
        return { started: 0, waiting, capped: false, not_allowed: true };
    }
    const d = deps({ ...given, db: store });
    const per_item = budget_usd(session_budget(d.env.DOCKET_ITEM_BUDGET_USD));
    const cap = monthly_cap_usd(d.env.DOCKET_MONTHLY_CAP_USD);
    const batch = await get_new_items(list, MAX_STARTS_PER_REQUEST + 1, d.db);
    const wanted = Math.min(batch.length, MAX_STARTS_PER_REQUEST);
    const spent = month_spend_usd(await get_spend_rows(d.db), per_item, new Date());
    const allowed = starts_within_cap(spent, cap, per_item, wanted);
    const capped = allowed < wanted;
    if (capped) {
        console.error(
            `research: monthly cap of $${cap} reached ($${spent.toFixed(2)} spent or reserved); ` +
                `starting ${allowed} of ${wanted}`
        );
    }
    const now = batch.slice(0, allowed);
    const results = await Promise.allSettled(now.map(item => start_research(item, list, d)));
    let started = 0;
    for (const r of results) {
        if (r.status === 'fulfilled' && r.value) started++;
        else if (r.status === 'rejected') console.error('research:', why(r.reason));
    }
    return { started, waiting: batch.length - started, capped };
}

/** What handle_session_event did, for the response and the tests. */
export type Handled =
    | 'ignored' // not an event or a session this app acts on
    | 'duplicate' // the item is already done or failed
    | 'pending' // the session hasn't finished yet
    | 'done'
    | 'failed';

const FINISHING_EVENTS = new Set(['session.status_idled', 'session.status_terminated']);

/**
 * Acts on a verified webhook event. On `session.status_idled` (or `session.status_terminated`)
 * it reads the session and its events and saves the outcome on the item named in the session's
 * metadata: the findings and `done`, or `failed` with the reason. An item already `done` or
 * `failed` is left alone, so a second delivery of the same event saves nothing.
 */
export async function handle_session_event(event: unknown, given: ResearchDeps = {}): Promise<Handled> {
    const { client, db } = deps(given);
    const data = (event as { data?: { type?: unknown; id?: unknown } } | null)?.data;
    if (!data || typeof data.type !== 'string' || !FINISHING_EVENTS.has(data.type)) return 'ignored';
    if (typeof data.id !== 'string' || !data.id) return 'ignored';

    const session = await client.beta.sessions.retrieve(data.id);
    const item_id = session.metadata?.item_id;
    if (!item_id) return 'ignored'; // not one of the app's research sessions
    const found = await get_item_for_research(item_id, db);
    if (!found) return 'ignored';
    const { item } = found;
    if (item.status === 'done' || item.status === 'failed') return 'duplicate';
    // An item that went back to `new`, or that a later session researches, isn't this session's
    if (item.status !== 'researching') return 'ignored';
    const known = item.session_id && !item.session_id.startsWith(CLAIM_PREFIX);
    if (known && item.session_id !== session.id) return 'ignored';

    const events: SessionEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id, {
        types: [...OUTCOME_EVENT_TYPES],
        order: 'asc'
    })) {
        events.push(e);
    }
    const outcome = session_outcome(session, events);
    if (outcome.kind === 'pending') return 'pending';
    return save_outcome(found, outcome, session.id, given);
}

/**
 * Saves a finished research's outcome on its item: the findings and `done`, or `failed` with the
 * reason. The one save path for both ways of researching: a Managed Agents session (from its
 * webhook) and a runner's result (lib/runner-api.ts). The caller has checked the item is still
 * `researching`. `session_id` is saved on the item (the session's id; '' for a runner).
 */
export async function save_outcome(
    found: { item: Item; list: List | null },
    outcome: Exclude<Outcome, { kind: 'pending' }>,
    session_id: string,
    given: ResearchDeps = {}
): Promise<'done' | 'failed'> {
    // Only the database: a runner's result never makes an Anthropic client
    const store = given.db ?? db();
    const { item } = found;
    // A retried item keeps the cost of its failed attempts (lib/retry.ts): this session's is added
    const cost =
        outcome.cost_usd === null ? {} : { cost_usd: add_costs(item.cost_usd, outcome.cost_usd) };
    if (outcome.kind === 'failed') {
        await update_item(item, { status: 'failed', session_id, error: outcome.reason, ...cost }, store);
        await continue_watched_list(found.list, { ...given, db: store });
        return 'failed';
    }
    // Findings first, then the status: if saving stops half-way the item is still `researching`,
    // the webhook (or the runner) is answered with an error, and the next delivery saves it all
    // again.
    await replace_findings(item, outcome.result.findings, store);
    await update_item(
        item,
        {
            status: 'done',
            session_id,
            summary: outcome.result.summary,
            answers: outcome.result.answers,
            error: '',
            ...cost
        },
        store
    );
    // An item from a watched InvokeDB table gets its answers written back to its row. Only once
    // `done` is saved, and a failure is noted on the item without failing it
    await write_back(item, found.list, outcome.result.answers, { ...given.write_back, db: store });
    await continue_watched_list(found.list, { ...given, db: store });
    return 'done';
}

/**
 * A list watching an InvokeDB table has nobody clicking Research: one delivery can add more rows
 * than start_next_batch starts at once, and items the monthly cap held back wait too. So each of
 * its sessions that finishes starts the list's next batch (still within the cap), until no `new`
 * item is left. A failure here is logged and never fails the event: the item's outcome is saved.
 */
async function continue_watched_list(list: List | null, given: ResearchDeps) {
    // A `local` list's next items are already `queued` for its runner
    if (!list?.source || list.runner === 'local') return;
    try {
        await start_next_batch(list, given);
    } catch (e) {
        console.error(`research: starting the next items of list ${list.id}:`, why(e));
    }
}

/**
 * A webhook delivery from Anthropic: verified with `client.beta.webhooks.unwrap()` on the raw body
 * and ANTHROPIC_WEBHOOK_SIGNING_KEY, then handled. 400 for a bad signature, 500 (so Anthropic
 * delivers it again) when it couldn't be handled, 200 otherwise.
 */
export async function handle_webhook(
    body: string,
    headers: Record<string, string>,
    given: ResearchDeps = {}
): Promise<{ status: number; message: string }> {
    const env = given.env ?? process.env;
    const key = env.ANTHROPIC_WEBHOOK_SIGNING_KEY?.trim();
    if (!key) {
        console.error('anthropic webhook: ANTHROPIC_WEBHOOK_SIGNING_KEY is not set');
        return { status: 500, message: 'not configured' };
    }
    const { client } = deps(given);
    let event: unknown;
    try {
        event = client.beta.webhooks.unwrap(body, { headers, key });
    } catch {
        return { status: 400, message: 'invalid signature' };
    }
    try {
        return { status: 200, message: await handle_session_event(event, given) };
    } catch (e) {
        console.error('anthropic webhook:', why(e));
        return { status: 500, message: 'could not handle the event' };
    }
}
