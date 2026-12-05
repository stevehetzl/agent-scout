import 'server-only';
import { owns } from './auth.ts';
import { parse_fields, type Field } from './fields.ts';
import { is_row_id } from './ids.ts';
import { db, type InvokeDB, type Row } from './invokedb.ts';
import { parse_columns_json, parse_mapping_json, type InvokeDBSource } from './invokedb-source.ts';
import {
    count_by_status,
    current_counts,
    item_status,
    ITEM_STATUSES,
    parse_answers,
    type ItemStatus,
    type ListInput
} from './lists.ts';
import { discovery_status, parse_suggestions, type DiscoveryStatus } from './discovery-session.ts';
import type { Candidate, Finding as ResultFinding } from './findings.ts';
import type { SpendRow } from './research-session.ts';
import { is_stale_claim, list_runner, RUNNER_CLAIM_PREFIX, type ListRunner } from './runner.ts';
import { TABLE } from './schema.ts';
import { new_webhook_token } from './webhook.ts';

// Reading and writing lists, items and findings in InvokeDB, for the pages and server actions.
// get_lists, get_list and get_item take the signed-in user's id and return nothing (no rows or
// null) for a list that isn't theirs. get_items, add_items and get_findings take the list or item
// those returned, so a page or action can't reach another user's lists by id. The research
// functions near the end (for lib/research.ts) take no user: the webhook's item id comes from the
// metadata of a session the app created, never from a request. The list webhook functions at the
// end take no user either: lib/list-webhook.ts checks the list's token instead, and
// lib/invokedb-watch.ts the InvokeDB webhook's signature. Of the discovery functions (for
// lib/discovery.ts), get_discovery and get_latest_discovery take a list from get_list; those
// finding a discovery by its session or key are the webhook's.

export type List = {
    id: string;
    user_id: string;
    name: string;
    brief: string;
    fields: Field[];
    /** The secret in the list's webhook URL; '' when it has none (the URL is off). */
    webhook_token: string;
    created_at: string;
    /**
     * The InvokeDB table the list watches, null when none. Its key and secret are encrypted: never
     * pass them to a client component.
     */
    source: InvokeDBSource | null;
    /** How its items are researched: Managed Agents, or its owner's runner (lib/runner.ts). */
    runner: ListRunner;
    /**
     * One of the demo user's lists (`demo` 1): read only. Research, searches, write-back and the
     * webhooks leave it alone, whatever its items' statuses.
     */
    demo: boolean;
};
export type ListSummary = List & { counts: Record<ItemStatus, number>; total: number };
export type Item = {
    id: string;
    list_id: string;
    input: string;
    status: ItemStatus;
    summary: string;
    answers: Record<string, unknown>;
    error: string;
    /** The Managed Agents session researching (or that researched) the item; '' before one starts. */
    session_id: string;
    cost_usd: number | null;
    created_at: string;
    /** The `_id` of the watched InvokeDB row the item came from; '' for other items. */
    source_row_id: string;
    /** Why the answers couldn't be written back to that row; '' otherwise. */
    writeback_error: string;
    /** When a runner claimed it; '' for items no runner claimed. */
    claimed_at: string;
};
export type Finding = {
    id: string;
    claim: string;
    source_url: string;
    source_title: string;
    quote: string;
    confidence: string;
};

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

function to_list(row: Row): List {
    return {
        id: row._id,
        user_id: str(row.user_id),
        name: str(row.name),
        brief: str(row.brief),
        fields: parse_fields(row.fields),
        webhook_token: str(row.webhook_token),
        created_at: str(row.created_at),
        source: to_source(row),
        runner: list_runner(row.runner),
        demo: row.demo === 1
    };
}

function to_source(row: Row): InvokeDBSource | null {
    const table = str(row.invokedb_table);
    if (!table) return null;
    return {
        table,
        input_columns: parse_columns_json(row.invokedb_input_columns),
        answer_columns: parse_mapping_json(row.invokedb_answer_columns),
        key: str(row.invokedb_key),
        secret: str(row.invokedb_secret)
    };
}

function to_item(row: Row): Item {
    return {
        id: row._id,
        list_id: str(row.list_id),
        input: str(row.input),
        status: item_status(row.status),
        summary: str(row.summary),
        answers: parse_answers(row.answers),
        error: str(row.error),
        session_id: str(row.session_id),
        cost_usd:
            typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd) ? row.cost_usd : null,
        created_at: str(row.created_at),
        source_row_id: str(row.source_row_id),
        writeback_error: str(row.writeback_error),
        claimed_at: str(row.claimed_at)
    };
}

function to_finding(row: Row): Finding {
    return {
        id: row._id,
        claim: str(row.claim),
        source_url: str(row.source_url),
        source_title: str(row.source_title),
        quote: str(row.quote),
        confidence: str(row.confidence)
    };
}

const by_id = (id: string) => [{ column: '_id', op: 'eq', value: id }];
const newest_first = [{ column: 'created_at', dir: 'desc' as const }];

function why(e: unknown): string {
    // InvokeDB errors never contain the key
    return e instanceof Error ? e.message : String(e);
}

/**
 * The user's lists, newest first, with how many items each has by status. The counts stored on
 * each list row are used while they're current (lib/lists.ts current_counts); a list whose items
 * changed since is counted again, reading only its own items, and the new counts are saved.
 */
export async function get_lists(user_id: string, client: InvokeDB = db()): Promise<ListSummary[]> {
    if (!user_id) return [];
    const rows = await client.query_all(TABLE.lists, {
        filters: [{ column: 'user_id', op: 'eq', value: user_id }],
        sort: newest_first
    });
    const now = Date.now();
    // The filter is the database's; the check is ours, so a list never shows up for another user
    const mine = rows.filter(row => owns(user_id, to_list(row)));
    return Promise.all(
        mine.map(async row => {
            const list = to_list(row);
            // A demo list is never written, not even its counts: they're counted on each view
            const counts =
                current_counts(row, now) ?? (await count_items(list.id, client, !list.demo));
            const total = ITEM_STATUSES.reduce((sum, s) => sum + counts[s], 0);
            return { ...list, counts, total };
        })
    );
}

/**
 * Counts a list's items by status and, if `save`, saves the counts on the list (a failed save is
 * logged).
 */
async function count_items(
    list_id: string,
    client: InvokeDB,
    save: boolean
): Promise<Record<ItemStatus, number>> {
    // Taken before reading, so a change landing during the read is newer than the count
    const counted_at = new Date().toISOString();
    const items = await client.query_all(TABLE.items, {
        filters: [{ column: 'list_id', op: 'eq', value: list_id }],
        fields: ['list_id', 'status']
    });
    const counts = count_by_status(items.filter(item => item.list_id === list_id));
    if (!save) return counts;
    try {
        await client.update(TABLE.lists, [
            { _id: list_id, item_counts: JSON.stringify(counts), counted_at }
        ]);
    } catch (e) {
        console.error(`data: saving the item counts of list ${list_id}:`, why(e));
    }
    return counts;
}

/**
 * Records on a list that its items changed, so the home page counts them again. Called after the
 * change is saved; a failed save is logged, not thrown (the counts catch up within
 * MAX_COUNT_AGE_MS), so it never turns a saved change into an error.
 */
async function mark_items_changed(list_id: string, client: InvokeDB): Promise<void> {
    if (!list_id) return;
    try {
        await client.update(TABLE.lists, [
            { _id: list_id, items_changed_at: new Date().toISOString() }
        ]);
    } catch (e) {
        console.error(`data: marking the items of list ${list_id} changed:`, why(e));
    }
}

/**
 * A list, if it exists and belongs to the user; null otherwise (the page shows a 404). A
 * malformed id is null without asking InvokeDB, which would answer 400.
 */
export async function get_list(
    id: string,
    user_id: string,
    client: InvokeDB = db()
): Promise<List | null> {
    if (!is_row_id(id) || !user_id) return null;
    const [row] = await client.query_all(TABLE.lists, { filters: by_id(id) });
    const list = row ? to_list(row) : null;
    return list && owns(user_id, list) ? list : null;
}

/**
 * Makes a list of the user's; the new list's id, found again by its webhook token (random, so only
 * this list has it), or null if reading it back found nothing. `runner` is how its items are
 * researched (`managed` when not given); the caller checks the user may use it (lib/runner.ts
 * chosen_runner).
 */
export async function create_list(
    input: ListInput & { runner?: ListRunner },
    user_id: string,
    client: InvokeDB = db()
): Promise<string | null> {
    if (!user_id) throw new Error('create_list needs the owner');
    const webhook_token = new_webhook_token();
    await client.insert(TABLE.lists, [
        {
            user_id,
            name: input.name,
            brief: input.brief,
            fields: JSON.stringify(input.fields),
            webhook_token,
            created_at: new Date().toISOString(),
            runner: input.runner ?? 'managed'
        }
    ]);
    const [row] = await client.query_all(TABLE.lists, {
        filters: [
            { column: 'user_id', op: 'eq', value: user_id },
            { column: 'webhook_token', op: 'eq', value: webhook_token }
        ]
    });
    return row && row.user_id === user_id && row.webhook_token === webhook_token ? row._id : null;
}

/** The status a list's new items get: `queued` for its owner's runner, else `new`. */
export function first_status(list: Partial<Pick<List, 'runner'>>): ItemStatus {
    return list.runner === 'local' ? 'queued' : 'new';
}

/**
 * Changes a list's name, brief and fields (the list from get_list). Items already researched keep
 * their answers, including those of a field taken away: nothing but the list row is written.
 */
export async function update_list(
    list: Pick<List, 'id'>,
    input: ListInput,
    client: InvokeDB = db(),
    /** The watched table's new field → column mapping, saved with the fields; omitted keeps it. */
    answer_columns?: Record<string, string>
): Promise<void> {
    await client.update(TABLE.lists, [
        {
            _id: list.id,
            name: input.name,
            brief: input.brief,
            fields: JSON.stringify(input.fields),
            ...(answer_columns ? { invokedb_answer_columns: JSON.stringify(answer_columns) } : {})
        }
    ]);
}

/** Changes how a list's items are researched (the list from get_list); the caller checks the choice. */
export async function set_list_runner(
    list: Pick<List, 'id'>,
    runner: ListRunner,
    client: InvokeDB = db()
): Promise<void> {
    await client.update(TABLE.lists, [{ _id: list.id, runner }]);
}

/**
 * Moves a list's items (the list from get_list) from one status to another, in one write; how
 * many moved. Only the status and updated_at change.
 */
export async function move_items_status(
    list: Pick<List, 'id'>,
    from: ItemStatus,
    to: ItemStatus,
    client: InvokeDB = db()
): Promise<number> {
    const items = await get_items_with_status(list, from, client);
    if (!items.length) return 0;
    const now = new Date().toISOString();
    try {
        await client.update(
            TABLE.items,
            items.map(item => ({ _id: item.id, status: to, updated_at: now }))
        );
    } finally {
        await mark_items_changed(list.id, client);
    }
    return items.length;
}

/** A list's items (the list from get_list), newest first. */
export async function get_items(list: Pick<List, 'id'>, client: InvokeDB = db()): Promise<Item[]> {
    const rows = await client.query_all(TABLE.items, {
        filters: [{ column: 'list_id', op: 'eq', value: list.id }],
        sort: newest_first
    });
    return rows.map(to_item);
}

/** An item, if it exists and its list belongs to the user; null otherwise (a malformed id too). */
export async function get_item(
    id: string,
    user_id: string,
    client: InvokeDB = db()
): Promise<Item | null> {
    if (!is_row_id(id) || !user_id) return null;
    const [row] = await client.query_all(TABLE.items, { filters: by_id(id) });
    if (!row) return null;
    const item = to_item(row);
    return (await get_list(item.list_id, user_id, client)) ? item : null;
}

/**
 * New items for a list (one from get_list), one per input, all `new` (`queued` on a `local` list,
 * so they wait for its owner's runner and nothing calls Anthropic).
 */
export async function add_items(
    list: Pick<List, 'id'> & Partial<Pick<List, 'runner'>>,
    inputs: string[],
    client: InvokeDB = db()
): Promise<void> {
    const now = new Date().toISOString();
    try {
        await client.insert(
            TABLE.items,
            inputs.map(input => ({
                list_id: list.id,
                input,
                status: first_status(list),
                created_at: now,
                updated_at: now
            }))
        );
    } finally {
        // Even when the insert failed part-way: some rows may have been saved
        if (inputs.length) await mark_items_changed(list.id, client);
    }
}

/** An item's findings (the item from get_item), oldest first. */
export async function get_findings(
    item: Pick<Item, 'id'>,
    client: InvokeDB = db()
): Promise<Finding[]> {
    const rows = await client.query_all(TABLE.findings, {
        filters: [{ column: 'item_id', op: 'eq', value: item.id }],
        sort: [{ column: 'created_at', dir: 'asc' }]
    });
    return rows.map(to_finding);
}

/**
 * The docket_users row for a GitHub user, made on their first sign-in; its `_id`. The login is
 * updated when it changed on GitHub. If two first sign-ins raced and made two rows, the oldest wins.
 */
export async function upsert_user(
    user: { github_id: number; login: string },
    client: InvokeDB = db()
): Promise<string> {
    const find = () =>
        client.query_all(TABLE.users, {
            filters: [{ column: 'github_id', op: 'eq', value: user.github_id }],
            sort: [{ column: 'created_at', dir: 'asc' }]
        });
    let [row] = await find();
    if (!row) {
        await client.insert(TABLE.users, [
            { github_id: user.github_id, login: user.login, created_at: new Date().toISOString() }
        ]);
        [row] = await find();
        if (!row) throw new Error('the new user row was not found after saving it');
    } else if (row.login !== user.login) {
        await client.update(TABLE.users, [{ _id: row._id, login: user.login }]);
    }
    return row._id;
}

/**
 * The shared demo user (`demo` 1, made by scripts/seed-demo.mjs) for See the demo, or null when
 * the demo isn't set up. The oldest one if there are several. Only reads.
 */
export async function get_demo_user(client: InvokeDB = db()): Promise<{ id: string; login: string } | null> {
    const rows = await client.query_all(TABLE.users, {
        filters: [{ column: 'demo', op: 'eq', value: 1 }],
        sort: [{ column: 'created_at', dir: 'asc' }]
    });
    // The filter is the database's; the check is ours
    const row = rows.find(r => r.demo === 1);
    return row ? { id: row._id, login: str(row.login) || 'demo' } : null;
}

/** Up to `limit` of a list's items still `new`, oldest first: the next ones to research. */
export async function get_new_items(
    list: Pick<List, 'id'>,
    limit: number,
    client: InvokeDB = db()
): Promise<Item[]> {
    return (await get_items_with_status(list, 'new', client)).slice(0, limit);
}

/**
 * Puts the list's items a runner claimed and never answered for STALE_CLAIM_MS back to `to`
 * (`queued` on a `local` list, for its runner to claim again; `new` on a list switched to
 * `managed`, for Research), with the claim cleared. Only a runner's claims (`runner:`), never a
 * managed session's. Returns how many went back.
 */
export async function requeue_stale_claims(
    list: Pick<List, 'id'>,
    to: 'queued' | 'new',
    now: number,
    client: InvokeDB = db()
): Promise<number> {
    let moved = 0;
    for (const item of await get_items_with_status(list, 'researching', client)) {
        if (!item.session_id.startsWith(RUNNER_CLAIM_PREFIX)) continue;
        if (!is_stale_claim(item.claimed_at, now)) continue;
        await update_item(item, { status: to, session_id: '', claimed_at: '' }, client);
        moved++;
    }
    return moved;
}

/** A list's items with a status, oldest first. */
export async function get_items_with_status(
    list: Pick<List, 'id'>,
    status: ItemStatus,
    client: InvokeDB = db()
): Promise<Item[]> {
    const rows = await client.query_all(TABLE.items, {
        filters: [
            { column: 'list_id', op: 'eq', value: list.id },
            { column: 'status', op: 'eq', value: status }
        ],
        sort: [{ column: 'created_at', dir: 'asc' }]
    });
    // The filter is the database's; the check is ours
    return rows.map(to_item).filter(item => item.list_id === list.id && item.status === status);
}

/** An item and its list by the item's id, for research: no user check (see the top of the file). */
export async function get_item_for_research(
    id: string,
    client: InvokeDB = db()
): Promise<{ item: Item; list: List | null } | null> {
    if (!id) return null;
    const [row] = await client.query_all(TABLE.items, { filters: by_id(id) });
    if (!row || row._id !== id) return null;
    const item = to_item(row);
    const [list_row] = item.list_id
        ? await client.query_all(TABLE.lists, { filters: by_id(item.list_id) })
        : [];
    return { item, list: list_row ? to_list(list_row) : null };
}

export type ItemChanges = Partial<{
    status: ItemStatus;
    session_id: string;
    summary: string;
    answers: Record<string, unknown>;
    cost_usd: number;
    error: string;
    writeback_error: string;
    claimed_at: string;
}>;

/**
 * Changes an item's research columns (answers as JSON text) and its updated_at. A status change
 * also marks the item's list changed, so its counts on the home page are counted again.
 */
export async function update_item(
    item: Pick<Item, 'id' | 'list_id'>,
    changes: ItemChanges,
    client: InvokeDB = db()
): Promise<void> {
    const { answers, ...rest } = changes;
    await client.update(TABLE.items, [
        {
            _id: item.id,
            ...rest,
            ...(answers === undefined ? {} : { answers: JSON.stringify(answers) }),
            updated_at: new Date().toISOString()
        }
    ]);
    if (changes.status !== undefined) await mark_items_changed(item.list_id, client);
}

/**
 * Every item's status, cost and last change, across all users: what the monthly spending cap
 * (lib/research.ts) is checked against, since the cap is the app's, not one user's. Demo lists'
 * rows are left out: their costs and statuses are sample data, not spending.
 */
export async function get_spend_rows(client: InvokeDB = db()): Promise<SpendRow[]> {
    const [items, discoveries, demo_lists] = await Promise.all([
        client.query_all(TABLE.items, {
            fields: ['list_id', 'status', 'cost_usd', 'updated_at', 'session_id']
        }),
        client.query_all(TABLE.discoveries, { fields: ['list_id', 'status', 'cost_usd', 'finished_at'] }),
        client.query_all(TABLE.lists, {
            filters: [{ column: 'demo', op: 'eq', value: 1 }],
            fields: ['demo']
        })
    ]);
    const demo = new Set(demo_lists.filter(row => row.demo === 1).map(row => row._id));
    const real = (row: Row) => !demo.has(str(row.list_id));
    return [
        ...items.filter(real).map(row => ({
            kind: 'item' as const,
            status: str(row.status),
            cost_usd: cost(row.cost_usd),
            updated_at: str(row.updated_at),
            // Claimed by a runner: researched on its owner's subscription, not the app's key
            local: str(row.session_id).startsWith(RUNNER_CLAIM_PREFIX)
        })),
        ...discoveries.filter(real).map(row => ({
            kind: 'discovery' as const,
            status: str(row.status),
            cost_usd: cost(row.cost_usd),
            updated_at: str(row.finished_at)
        }))
    ];
}

function cost(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** What makes two finding rows the same finding. */
function finding_key(f: ResultFinding | Row): string {
    return JSON.stringify([
        str(f.claim),
        str(f.source_url),
        str(f.source_title),
        str(f.quote),
        str(f.confidence)
    ]);
}

/**
 * Makes `findings` the item's findings, safely when two deliveries of the same session's result
 * run at once (InvokeDB has no conditional writes, so they can't be kept apart):
 * 1. rows that aren't one of `findings` (left from something else) are deleted;
 * 2. only the findings the item doesn't have yet are inserted;
 * 3. the rows are read again and, for each finding, every copy but the one with the smallest
 *    `_id` is deleted. Every writer keeps that same row, so it is never deleted, and the last
 *    writer to read sees all the inserts: whatever the interleaving, each finding ends up once.
 */
export async function replace_findings(
    item: Pick<Item, 'id'>,
    findings: ResultFinding[],
    client: InvokeDB = db()
): Promise<void> {
    const mine = async () =>
        (
            await client.query_all(TABLE.findings, {
                filters: [{ column: 'item_id', op: 'eq', value: item.id }]
            })
        ).filter(row => row.item_id === item.id);
    const wanted = new Map(findings.map(f => [finding_key(f), f]));

    const old = await mine();
    const stale = old.filter(row => !wanted.has(finding_key(row))).map(row => row._id);
    if (stale.length) await client.delete(TABLE.findings, stale);
    const have = new Set(old.map(finding_key));
    const now = new Date().toISOString();
    const missing = [...wanted].filter(([key]) => !have.has(key)).map(([, f]) => f);
    if (missing.length) {
        await client.insert(
            TABLE.findings,
            missing.map(f => ({
                item_id: item.id,
                claim: f.claim,
                source_url: f.source_url,
                source_title: f.source_title,
                quote: f.quote,
                confidence: f.confidence,
                created_at: now
            }))
        );
    }

    const kept = new Map<string, string>();
    const copies: string[] = [];
    for (const row of (await mine()).sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0))) {
        const key = finding_key(row);
        if (kept.has(key)) copies.push(row._id);
        else kept.set(key, row._id);
    }
    if (copies.length) await client.delete(TABLE.findings, copies);
}

/** Gives a list (one from get_list) a new webhook token; the old URL stops working. */
export async function set_webhook_token(
    list: Pick<List, 'id'>,
    token: string,
    client: InvokeDB = db()
): Promise<void> {
    await client.update(TABLE.lists, [{ _id: list.id, webhook_token: token }]);
}

/** A list by id for its webhook, whoever owns it: the caller checks the token. */
export async function get_list_for_webhook(
    id: string,
    client: InvokeDB = db()
): Promise<List | null> {
    if (!id) return null;
    const [row] = await client.query_all(TABLE.lists, { filters: by_id(id) });
    return row && row._id === id ? to_list(row) : null;
}

/** When each of a list's items was added (`created_at`), for the webhook's hourly limit. */
export async function get_item_times(
    list: Pick<List, 'id'>,
    client: InvokeDB = db()
): Promise<string[]> {
    const rows = await client.query_all(TABLE.items, {
        filters: [{ column: 'list_id', op: 'eq', value: list.id }],
        fields: ['list_id', 'created_at']
    });
    return rows.filter(row => row.list_id === list.id).map(row => str(row.created_at));
}

/** A request to a list's webhook with an Idempotency-Key (see docket_webhook_requests). */
export type WebhookRequest = {
    id: string;
    claim: string;
    /** 0 while it's being handled, then its HTTP status. */
    status: number;
    response: string;
    created_at: string;
};

/**
 * The list's requests with this Idempotency-Key made since `since` (an ISO time), oldest first
 * (by created_at, then by claim). The order only picks which saved answer to replay: which
 * request adds the items never depends on it (see lib/list-webhook.ts).
 */
export async function get_webhook_requests(
    list: Pick<List, 'id'>,
    key: string,
    since: string,
    client: InvokeDB = db()
): Promise<WebhookRequest[]> {
    const rows = await client.query_all(TABLE.webhook_requests, {
        filters: [
            { column: 'list_id', op: 'eq', value: list.id },
            { column: 'key', op: 'eq', value: key }
        ]
    });
    const since_ms = Date.parse(since);
    return rows
        .filter(row => row.list_id === list.id && row.key === key)
        .filter(row => Date.parse(str(row.created_at)) >= since_ms)
        .map(row => ({
            id: row._id,
            claim: str(row.claim),
            status: Number(row.status) || 0,
            response: str(row.response),
            created_at: str(row.created_at)
        }))
        .sort((a, b) => {
            const by_time = Date.parse(a.created_at) - Date.parse(b.created_at);
            return by_time || (a.claim < b.claim ? -1 : a.claim > b.claim ? 1 : 0);
        });
}

/** Records that a request with this key is being handled (status 0), under a random `claim`. */
export async function claim_webhook_request(
    list: Pick<List, 'id'>,
    key: string,
    claim: string,
    now: string,
    client: InvokeDB = db()
): Promise<void> {
    await client.insert(TABLE.webhook_requests, [
        { list_id: list.id, key, claim, status: 0, created_at: now }
    ]);
}

/** Saves the response a request gave, for the next request with the same key. */
export async function finish_webhook_request(
    id: string,
    status: number,
    response: unknown,
    client: InvokeDB = db()
): Promise<void> {
    await client.update(TABLE.webhook_requests, [
        { _id: id, status, response: JSON.stringify(response) }
    ]);
}

/** Forgets requests that added nothing, so the same key can be tried again. */
export async function drop_webhook_requests(ids: string[], client: InvokeDB = db()): Promise<void> {
    if (ids.length) await client.delete(TABLE.webhook_requests, ids);
}

/** The watched-table settings to store on a list; key and secret already encrypted. */
export type SourceSettings = {
    table: string;
    input_columns: string[];
    answer_columns: Record<string, string>;
    key: string;
    secret: string;
};

/**
 * Makes a list (one from get_list) watch an InvokeDB table, or stops it watching with null (its
 * key and secret are cleared too).
 */
export async function set_invokedb_source(
    list: Pick<List, 'id'>,
    settings: SourceSettings | null,
    client: InvokeDB = db()
): Promise<void> {
    await client.update(TABLE.lists, [
        {
            _id: list.id,
            invokedb_table: settings?.table ?? '',
            invokedb_input_columns: settings ? JSON.stringify(settings.input_columns) : '',
            invokedb_answer_columns: settings ? JSON.stringify(settings.answer_columns) : '',
            invokedb_key: settings?.key ?? '',
            invokedb_secret: settings?.secret ?? ''
        }
    ]);
}

/** A search for items to add to a list (see docket_discoveries in lib/schema.ts). */
export type Discovery = {
    id: string;
    list_id: string;
    request: string;
    count: number;
    key: string;
    /** The finder's session; '' before it starts (or if saving its id failed). */
    session_id: string;
    status: DiscoveryStatus;
    /** The candidates not already on the list, once `done`. */
    suggestions: Candidate[];
    error: string;
    cost_usd: number | null;
    created_at: string;
    finished_at: string;
};

function to_discovery(row: Row): Discovery {
    return {
        id: row._id,
        list_id: str(row.list_id),
        request: str(row.request),
        count: typeof row.count === 'number' && Number.isFinite(row.count) ? row.count : 0,
        key: str(row.key),
        session_id: str(row.session_id),
        status: discovery_status(row.status),
        suggestions: parse_suggestions(row.suggestions),
        error: str(row.error),
        cost_usd: cost(row.cost_usd),
        created_at: str(row.created_at),
        finished_at: str(row.finished_at)
    };
}

/**
 * A new discovery for a list (one from get_list), `finding`, read back by its random `key`; null
 * if reading it back found nothing.
 */
export async function create_discovery(
    list: Pick<List, 'id'>,
    input: { request: string; count: number; key: string },
    client: InvokeDB = db()
): Promise<Discovery | null> {
    await client.insert(TABLE.discoveries, [
        {
            list_id: list.id,
            request: input.request,
            count: input.count,
            key: input.key,
            status: 'finding',
            created_at: new Date().toISOString()
        }
    ]);
    return get_discovery_by_key(input.key, client);
}

/** A discovery by the random key in its session's metadata, for the webhook: no user check. */
export async function get_discovery_by_key(key: string, client: InvokeDB = db()): Promise<Discovery | null> {
    if (!key) return null;
    const [row] = await client.query_all(TABLE.discoveries, {
        filters: [{ column: 'key', op: 'eq', value: key }]
    });
    return row && row.key === key ? to_discovery(row) : null;
}

/** A discovery by its session's id, for the webhook: no user check. */
export async function get_discovery_by_session(
    session_id: string,
    client: InvokeDB = db()
): Promise<Discovery | null> {
    if (!session_id) return null;
    const [row] = await client.query_all(TABLE.discoveries, {
        filters: [{ column: 'session_id', op: 'eq', value: session_id }]
    });
    return row && row.session_id === session_id ? to_discovery(row) : null;
}

/** A list's newest discovery (the list from get_list), or null if it has none. */
export async function get_latest_discovery(
    list: Pick<List, 'id'>,
    client: InvokeDB = db()
): Promise<Discovery | null> {
    const rows = await client.query_all(TABLE.discoveries, {
        filters: [{ column: 'list_id', op: 'eq', value: list.id }],
        sort: newest_first
    });
    const row = rows.find(r => r.list_id === list.id);
    return row ? to_discovery(row) : null;
}

/** One of a list's discoveries (the list from get_list), or null if it isn't that list's. */
export async function get_discovery(
    id: string,
    list: Pick<List, 'id'>,
    client: InvokeDB = db()
): Promise<Discovery | null> {
    if (!is_row_id(id)) return null;
    const [row] = await client.query_all(TABLE.discoveries, { filters: by_id(id) });
    return row && row._id === id && row.list_id === list.id ? to_discovery(row) : null;
}

export type DiscoveryChanges = Partial<{
    status: DiscoveryStatus;
    session_id: string;
    suggestions: Candidate[];
    error: string;
    cost_usd: number;
    finished_at: string;
}>;

/** Changes a discovery's columns (suggestions as JSON text). */
export async function update_discovery(
    discovery: Pick<Discovery, 'id'>,
    changes: DiscoveryChanges,
    client: InvokeDB = db()
): Promise<void> {
    const { suggestions, ...rest } = changes;
    await client.update(TABLE.discoveries, [
        {
            _id: discovery.id,
            ...rest,
            ...(suggestions === undefined ? {} : { suggestions: JSON.stringify(suggestions) })
        }
    ]);
}

/** A "Research these" claim on a discovery (see docket_discovery_claims). */
export type DiscoveryClaim = { id: string; claim: string; created_at: string };

/**
 * Saves a "Research these" claim on a discovery, then returns all its claims, this one too. If
 * saving it fails, a copy that may have been saved anyway is dropped before the error is thrown,
 * so it doesn't hold the discovery.
 */
export async function claim_discovery(
    discovery: Pick<Discovery, 'id'>,
    claim: string,
    client: InvokeDB = db()
): Promise<DiscoveryClaim[]> {
    const all = async () =>
        (
            await client.query_all(TABLE.discovery_claims, {
                filters: [{ column: 'discovery_id', op: 'eq', value: discovery.id }]
            })
        )
            .filter(row => row.discovery_id === discovery.id)
            .map(row => ({ id: row._id, claim: str(row.claim), created_at: str(row.created_at) }));
    try {
        await client.insert(TABLE.discovery_claims, [
            { discovery_id: discovery.id, claim, created_at: new Date().toISOString() }
        ]);
    } catch (e) {
        await all()
            .then(rows => drop_discovery_claims(rows.filter(r => r.claim === claim).map(r => r.id), client))
            .catch(() => {}); // the first error is the one to report
        throw e;
    }
    return all();
}

/** Drops "Research these" claims that added nothing, so trying again works. */
export async function drop_discovery_claims(ids: string[], client: InvokeDB = db()): Promise<void> {
    if (ids.length) await client.delete(TABLE.discovery_claims, ids);
}

/** A list's item texts, for telling which candidates are already on it: no user check. */
export async function get_item_names(list: Pick<List, 'id'>, client: InvokeDB = db()): Promise<string[]> {
    const rows = await client.query_all(TABLE.items, {
        filters: [{ column: 'list_id', op: 'eq', value: list.id }],
        fields: ['list_id', 'input', 'created_at'],
        sort: newest_first
    });
    return rows.filter(row => row.list_id === list.id).map(row => str(row.input));
}

/**
 * New items for a list from rows of its watched table, one per row not already an item (by
 * `source_row_id`), all `new` (`queued` on a `local` list); how many it added. Safe when the
 * same delivery comes twice, even at once (InvokeDB has no conditional writes): after inserting,
 * the list's items are read again and, of the items made from one row, every `new` (or `queued`)
 * one but the one with the smallest `_id` is deleted. Every writer keeps that same item, so each
 * row ends up as one item. (A copy another writer started researching in between is left alone:
 * it's never deleted while it runs.)
 */
export async function add_source_items(
    list: Pick<List, 'id'> & Partial<Pick<List, 'runner'>>,
    rows: { row_id: string; input: string }[],
    client: InvokeDB = db()
): Promise<number> {
    const from_rows = async () =>
        (
            await client.query_all(TABLE.items, {
                filters: [{ column: 'list_id', op: 'eq', value: list.id }]
            })
        ).filter(row => row.list_id === list.id && str(row.source_row_id));
    const have = new Set((await from_rows()).map(row => str(row.source_row_id)));
    const missing = new Map<string, string>();
    for (const { row_id, input } of rows) {
        if (row_id && input && !have.has(row_id) && !missing.has(row_id)) missing.set(row_id, input);
    }
    if (!missing.size) return 0;
    const now = new Date().toISOString();
    try {
        await client.insert(
            TABLE.items,
            [...missing].map(([row_id, input]) => ({
                list_id: list.id,
                input,
                status: first_status(list),
                source_row_id: row_id,
                created_at: now,
                updated_at: now
            }))
        );
    } finally {
        // Even when the insert failed part-way: some rows may have been saved
        await mark_items_changed(list.id, client);
    }

    const kept = new Set<string>();
    const copies: string[] = [];
    const sorted = (await from_rows()).sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    for (const row of sorted) {
        const row_id = str(row.source_row_id);
        if (!kept.has(row_id)) kept.add(row_id);
        else if (item_status(row.status) === first_status(list)) copies.push(row._id);
    }
    if (copies.length) await client.delete(TABLE.items, copies);
    return missing.size;
}

/** A user's GitHub login by their docket_users `_id`; '' when there is no such user. */
export async function get_user_login(user_id: string, client: InvokeDB = db()): Promise<string> {
    if (!user_id) return '';
    const [row] = await client.query_all(TABLE.users, { filters: by_id(user_id) });
    return row && row._id === user_id ? str(row.login) : '';
}

// Runner tokens and claims (lib/runner.ts, lib/runner-api.ts). get_runner_tokens and
// delete_runner_token take the signed-in user's id; find_runner_token takes the hash of the token
// a runner sent, and everything a runner then reaches is the lists of that token's user.

export type RunnerToken = {
    id: string;
    user_id: string;
    name: string;
    created_at: string;
    last_used_at: string;
    rate_window_at: string;
    rate_count: number;
};

function to_runner_token(row: Row): RunnerToken {
    return {
        id: row._id,
        user_id: str(row.user_id),
        name: str(row.name),
        created_at: str(row.created_at),
        last_used_at: str(row.last_used_at),
        rate_window_at: str(row.rate_window_at),
        rate_count: typeof row.rate_count === 'number' ? row.rate_count : 0
    };
}

/** The user's runner tokens, newest first (never the tokens themselves: only hashes are stored). */
export async function get_runner_tokens(user_id: string, client: InvokeDB = db()): Promise<RunnerToken[]> {
    if (!user_id) return [];
    const rows = await client.query_all(TABLE.runner_tokens, {
        filters: [{ column: 'user_id', op: 'eq', value: user_id }],
        sort: newest_first
    });
    return rows.map(to_runner_token).filter(t => t.user_id === user_id);
}

/** Saves a new runner token of the user's, by its hash. */
export async function create_runner_token(
    user_id: string,
    name: string,
    token_hash: string,
    client: InvokeDB = db()
): Promise<void> {
    if (!user_id) throw new Error('create_runner_token needs the owner');
    await client.insert(TABLE.runner_tokens, [
        { user_id, name, token_hash, created_at: new Date().toISOString(), rate_count: 0 }
    ]);
}

/** Revokes one of the user's runner tokens (deletes it); false when the user has no such token. */
export async function delete_runner_token(
    id: string,
    user_id: string,
    client: InvokeDB = db()
): Promise<boolean> {
    if (!is_row_id(id) || !user_id) return false;
    const [row] = await client.query_all(TABLE.runner_tokens, { filters: by_id(id) });
    if (!row || row._id !== id || str(row.user_id) !== user_id) return false;
    await client.delete(TABLE.runner_tokens, [id]);
    return true;
}

/** The runner token with this hash; null when there is none (never made, or revoked). */
export async function find_runner_token(
    token_hash: string,
    client: InvokeDB = db()
): Promise<RunnerToken | null> {
    if (!token_hash) return null;
    const [row] = await client.query_all(TABLE.runner_tokens, {
        filters: [{ column: 'token_hash', op: 'eq', value: token_hash }]
    });
    if (!row || row.token_hash !== token_hash) return null;
    const token = to_runner_token(row);
    return token.user_id ? token : null;
}

/** Saves a token's use: when, and its request count in the current rate window. */
export async function touch_runner_token(
    token: Pick<RunnerToken, 'id'>,
    rate: { window_at: string; count: number },
    now: string,
    client: InvokeDB = db()
): Promise<void> {
    await client.update(TABLE.runner_tokens, [
        { _id: token.id, last_used_at: now, rate_window_at: rate.window_at, rate_count: rate.count }
    ]);
}

/** The user's lists researched by their runner (`local`), oldest first. */
export async function get_runner_lists(user_id: string, client: InvokeDB = db()): Promise<List[]> {
    if (!user_id) return [];
    const rows = await client.query_all(TABLE.lists, {
        filters: [{ column: 'user_id', op: 'eq', value: user_id }],
        sort: [{ column: 'created_at', dir: 'asc' }]
    });
    // The filter is the database's; the check is ours, so a runner never gets another user's list
    return rows.map(to_list).filter(list => owns(user_id, list) && list.runner === 'local');
}
