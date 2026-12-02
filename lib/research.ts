import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import {
    get_item_for_research,
    get_new_items,
    replace_findings,
    update_item,
    type Item,
    type List
} from './data.ts';
import { db, type InvokeDB } from './invokedb.ts';
import {
    build_research_message,
    MAX_STARTS_PER_REQUEST,
    OUTCOME_EVENT_TYPES,
    session_budget,
    session_outcome,
    type SessionEvent,
    type SessionInfo
} from './research-session.ts';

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
 * Starts researching one item of `list`: a session on SCOUT_AGENT_ID / SCOUT_ENVIRONMENT_ID with a
 * budget, the item's id in its metadata and one user message (the item text delimited, as data).
 * The item is marked `researching` before the session is made, so a second request doesn't pick
 * it up too; if the session can't be made it goes back to `new` with the reason. True if started.
 */
export async function start_research(
    item: Pick<Item, 'id' | 'input'>,
    list: Pick<List, 'brief' | 'fields'>,
    given: ResearchDeps = {}
): Promise<boolean> {
    const { client, db, env } = deps(given);
    const agent = env.SCOUT_AGENT_ID?.trim();
    const environment_id = env.SCOUT_ENVIRONMENT_ID?.trim();
    if (!agent || !environment_id) {
        console.error('research: SCOUT_AGENT_ID or SCOUT_ENVIRONMENT_ID is not set');
        return false;
    }
    const budget = session_budget(env.SCOUT_ITEM_BUDGET_USD);

    await update_item(item.id, { status: 'researching', session_id: '', error: '' }, db);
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
            item.id,
            { status: 'new', error: 'The research could not be started. Try again in a moment.' },
            db
        );
        return false;
    }
    try {
        await update_item(item.id, { session_id }, db);
    } catch (e) {
        // The session runs anyway and the webhook finds the item by the session's metadata
        console.error(`research: saving session ${session_id} on item ${item.id}:`, why(e));
    }
    return true;
}

/**
 * Starts the next of a list's `new` items, oldest first, at most MAX_STARTS_PER_REQUEST. Returns
 * how many started and how many are still waiting after them.
 */
export async function start_next_batch(
    list: Pick<List, 'id' | 'brief' | 'fields'>,
    given: ResearchDeps = {}
): Promise<{ started: number; waiting: number }> {
    const d = deps(given);
    const batch = await get_new_items(list, MAX_STARTS_PER_REQUEST + 1, d.db);
    const now = batch.slice(0, MAX_STARTS_PER_REQUEST);
    const results = await Promise.allSettled(now.map(item => start_research(item, list, d)));
    let started = 0;
    for (const r of results) {
        if (r.status === 'fulfilled' && r.value) started++;
        else if (r.status === 'rejected') console.error('research:', why(r.reason));
    }
    return { started, waiting: batch.length - started };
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
    if (item.session_id && item.session_id !== session.id) return 'ignored';

    const events: SessionEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id, {
        types: [...OUTCOME_EVENT_TYPES],
        order: 'asc'
    })) {
        events.push(e);
    }
    const outcome = session_outcome(session, events);
    if (outcome.kind === 'pending') return 'pending';
    const cost = outcome.cost_usd === null ? {} : { cost_usd: outcome.cost_usd };
    if (outcome.kind === 'failed') {
        await update_item(
            item.id,
            { status: 'failed', session_id: session.id, error: outcome.reason, ...cost },
            db
        );
        return 'failed';
    }
    // Findings first, then the status: if saving stops half-way the item is still `researching`,
    // the webhook is answered with an error, and the next delivery saves it all again.
    await replace_findings(item, outcome.result.findings, db);
    await update_item(
        item.id,
        {
            status: 'done',
            session_id: session.id,
            summary: outcome.result.summary,
            answers: outcome.result.answers,
            error: '',
            ...cost
        },
        db
    );
    return 'done';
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
