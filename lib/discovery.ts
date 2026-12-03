import 'server-only';
import { randomUUID } from 'node:crypto';
import { DEMO_READ_ONLY } from './auth.ts';
import { month_spend, resolve_deps, why, type ResearchClient, type ResearchDeps } from './agent-client.ts';
import {
    add_items,
    claim_discovery,
    create_discovery,
    drop_discovery_claims,
    get_discovery,
    get_discovery_by_key,
    get_discovery_by_session,
    get_item_names,
    get_latest_discovery,
    get_user_login,
    update_discovery,
    type Discovery,
    type List
} from './data.ts';
import {
    build_discovery_message,
    DISCOVERY_READER,
    MAX_DISCOVERY_COUNT,
    is_running,
    names_to_add,
    new_candidates,
    type DiscoveryRequest
} from './discovery-session.ts';
import { db as default_db, type InvokeDB } from './invokedb.ts';
import {
    discovery_budget,
    OUTCOME_EVENT_TYPES,
    read_outcome,
    starts_within_cap,
    type SessionEvent,
    type SessionInfo
} from './research-session.ts';
import { can_use_managed } from './runner.ts';

// Finding items for a list on Claude Managed Agents. start_discovery starts one session of the
// finder agent (DOCKET_FINDER_AGENT_ID) for a request and returns at once; Anthropic's webhook
// reports it finished like a research session (lib/research.ts hands it to
// handle_discovery_session), and the candidates not already on the list are saved on the
// discovery as suggestions. Nothing is researched until the user picks suggestions and
// add_suggestions makes them items. The Anthropic client and the database are injectable.

export type Started = { ok: true; discovery: Discovery } | { ok: false; error: string };

const COULD_NOT_START = 'The search could not be started. Try again in a moment.';

/** Why a list whose owner isn't in DOCKET_MANAGED_LOGINS can't search (the finder uses the app's key). */
export const NOT_MANAGED =
    "Finding items runs on the app's own API key, which isn't available to your account. Add the items yourself instead.";

/**
 * Starts a discovery for `list`: one finder session with a budget (DOCKET_DISCOVERY_BUDGET_USD),
 * a random key in its metadata, and one user message (the request and the list's items, delimited
 * as data). Refused while another search of the list is running, and when it wouldn't fit under
 * the monthly cap. The discovery row is saved before the session is made, and marked `failed` if
 * the session can't be made. The finder runs on the app's key, so only a list whose owner's login
 * is in DOCKET_MANAGED_LOGINS can search: one person's key never works for another person's list.
 * A demo list is refused before anything is called.
 */
export async function start_discovery(
    list: Pick<List, 'id' | 'user_id'> & Partial<Pick<List, 'demo'>>,
    input: DiscoveryRequest,
    given: ResearchDeps = {}
): Promise<Started> {
    if (list.demo) return { ok: false, error: DEMO_READ_ONLY };
    // Checked before any Anthropic client is made or anything is written
    const store = given.db ?? default_db();
    const login = await get_user_login(list.user_id, store);
    if (!can_use_managed(login, (given.env ?? process.env).DOCKET_MANAGED_LOGINS)) {
        console.error(`discovery: list ${list.id}'s owner is not in DOCKET_MANAGED_LOGINS; starting nothing`);
        return { ok: false, error: NOT_MANAGED };
    }
    const { client, db, env } = resolve_deps({ ...given, db: store });
    const agent = env.DOCKET_FINDER_AGENT_ID?.trim();
    const environment_id = env.DOCKET_ENVIRONMENT_ID?.trim();
    if (!agent || !environment_id) {
        console.error('discovery: DOCKET_FINDER_AGENT_ID or DOCKET_ENVIRONMENT_ID is not set');
        return { ok: false, error: 'Finding items is not set up on this server yet.' };
    }
    const budget = discovery_budget(env.DOCKET_DISCOVERY_BUDGET_USD);
    const count = Math.max(1, Math.min(MAX_DISCOVERY_COUNT, Math.floor(input.count)));

    const latest = await get_latest_discovery(list, db);
    if (is_running(latest)) {
        return { ok: false, error: 'A search for this list is already running. Its suggestions appear here when it ends.' };
    }
    const { spent, cap, per_discovery } = await month_spend({ db, env });
    if (starts_within_cap(spent, cap, per_discovery, 1) < 1) {
        console.error(`discovery: monthly cap of $${cap} reached ($${spent.toFixed(2)} spent or reserved)`);
        return {
            ok: false,
            error: "This month's research budget is used up, so the search can't start. Try again next month."
        };
    }

    const existing = await get_item_names(list, db);
    const key = randomUUID();
    const discovery = await create_discovery(list, { request: input.request, count, key }, db);
    if (!discovery) return { ok: false, error: COULD_NOT_START };
    let session_id: string;
    try {
        const session = await client.beta.sessions.create({
            agent,
            environment_id,
            budget,
            metadata: { discovery_key: key },
            initial_events: [
                {
                    type: 'user.message',
                    content: [
                        { type: 'text', text: build_discovery_message({ request: input.request, count }, existing) }
                    ]
                }
            ]
        });
        session_id = session.id;
    } catch (e) {
        console.error(`discovery: starting ${discovery.id}:`, why(e));
        await update_discovery(
            discovery,
            { status: 'failed', error: COULD_NOT_START, finished_at: new Date().toISOString() },
            db
        );
        return { ok: false, error: COULD_NOT_START };
    }
    try {
        await update_discovery(discovery, { session_id }, db);
    } catch (e) {
        // The session runs anyway and the webhook finds the discovery by the key in its metadata
        console.error(`discovery: saving session ${session_id} on ${discovery.id}:`, why(e));
    }
    return { ok: true, discovery: { ...discovery, session_id } };
}

/** What handle_discovery_session did (the same words as lib/research.ts Handled). */
export type DiscoveryHandled = 'ignored' | 'duplicate' | 'pending' | 'done' | 'failed';

/**
 * Saves a finished finder session's outcome on its discovery, found by the session's id (or, if
 * saving that failed, by the key in its metadata): the candidates not already on the list as
 * suggestions and `done`, or `failed` with the reason. A discovery no longer `finding` is left
 * alone, so a second delivery of the same event never adds suggestions twice.
 */
export async function handle_discovery_session(
    session: SessionInfo,
    deps: { client: ResearchClient; db: InvokeDB }
): Promise<DiscoveryHandled> {
    const { client, db } = deps;
    const discovery =
        (await get_discovery_by_session(session.id, db)) ??
        (await get_discovery_by_key(session.metadata?.discovery_key ?? '', db));
    if (!discovery) return 'ignored'; // not one of the app's sessions
    if (discovery.status !== 'finding') return 'duplicate';
    if (discovery.session_id && discovery.session_id !== session.id) return 'ignored';

    const events: SessionEvent[] = [];
    for await (const e of client.beta.sessions.events.list(session.id, {
        types: [...OUTCOME_EVENT_TYPES],
        order: 'asc'
    })) {
        events.push(e);
    }
    const outcome = read_outcome(session, events, DISCOVERY_READER);
    if (outcome.kind === 'pending') return 'pending';
    const finished = {
        session_id: session.id,
        finished_at: new Date().toISOString(),
        ...(outcome.cost_usd === null ? {} : { cost_usd: outcome.cost_usd })
    };
    if (outcome.kind === 'failed') {
        await update_discovery(discovery, { status: 'failed', error: outcome.reason, ...finished }, db);
        return 'failed';
    }
    const existing = await get_item_names({ id: discovery.list_id }, db);
    const suggestions = new_candidates(
        outcome.result.candidates,
        existing,
        discovery.count > 0 ? discovery.count : MAX_DISCOVERY_COUNT
    );
    // One write with everything: a second delivery running at once writes the same values
    await update_discovery(discovery, { status: 'done', suggestions, error: '', ...finished }, db);
    return 'done';
}

/** How long a "Research these" claim holds a discovery that is still `done` (10 minutes). */
export const CLAIM_EXPIRES_MS = 10 * 60 * 1000;

export type Added ={ ok: true; added: number; skipped: number } | { ok: false; error: string };

/**
 * Adds the picked suggestions (by their index) of one of the list's discoveries as `new` items,
 * leaving out any already on the list, and marks the discovery `added`. The discovery is claimed
 * first (a row in docket_discovery_claims that must be its only one), so a second click, even
 * from another tab at the same moment, doesn't add them again. If
 * adding fails it goes back to `done`, and trying again adds only what's still missing. The caller
 * starts the research.
 */
export async function add_suggestions(
    list: Pick<List, 'id'> & Partial<Pick<List, 'runner' | 'demo'>>,
    discovery_id: string,
    picked: number[],
    db: InvokeDB
): Promise<Added> {
    if (list.demo) return { ok: false, error: DEMO_READ_ONLY };
    const discovery = await get_discovery(discovery_id, list, db);
    if (!discovery) return { ok: false, error: 'Those suggestions no longer exist.' };
    if (discovery.status === 'added') return { ok: false, error: 'These suggestions were already added.' };
    if (discovery.status !== 'done') return { ok: false, error: 'These suggestions are no longer waiting.' };
    const chosen = [...new Set(picked)]
        .filter(i => Number.isInteger(i) && i >= 0 && i < discovery.suggestions.length)
        .sort((a, b) => a - b)
        .map(i => discovery.suggestions[i].name);
    if (!chosen.length) return { ok: false, error: 'Tick at least one suggestion to research.' };

    // Claim it. A request goes on only if, once its claim is saved, its claim is the only one on
    // the discovery. Of two claims, the read after the one saved second sees the other, so at
    // most one request goes on. Two that overlap can each see the other and both back off,
    // dropping their claims so trying again works: the price of never adding them twice. A claim
    // older than CLAIM_EXPIRES_MS on a discovery still `done` belongs to a request that died
    // before adding anything, so it no longer counts.
    const claim = randomUUID();
    const claims = await claim_discovery(discovery, claim, db);
    const mine = claims.find(c => c.claim === claim);
    if (!mine) return { ok: false, error: 'These suggestions could not be added. Try again in a moment.' };
    const since = Date.now() - CLAIM_EXPIRES_MS;
    if (claims.some(c => c.id !== mine.id && !(Date.parse(c.created_at) < since))) {
        await drop_discovery_claims([mine.id], db);
        return {
            ok: false,
            error: 'These suggestions are already being added. Reload the page, and if they are still waiting, try again.'
        };
    }
    await update_discovery(discovery, { status: 'added' }, db);

    const names = names_to_add(chosen, await get_item_names(list, db));
    try {
        if (names.length) await add_items(list, names, db);
    } catch (e) {
        // Reopened, and the claim dropped: trying again adds only what is still missing
        await update_discovery(discovery, { status: 'done' }, db)
            .then(() => drop_discovery_claims([mine.id], db))
            .catch(err => console.error(`discovery: reopening ${discovery.id}:`, why(err)));
        throw e;
    }
    return { ok: true, added: names.length, skipped: chosen.length - names.length };
}

/** Puts away a list's waiting suggestions without adding any. */
export async function dismiss_suggestions(
    list: Pick<List, 'id'>,
    discovery_id: string,
    db: InvokeDB
): Promise<boolean> {
    const discovery = await get_discovery(discovery_id, list, db);
    if (!discovery || discovery.status !== 'done') return false;
    await update_discovery(discovery, { status: 'dismissed' }, db);
    return true;
}
