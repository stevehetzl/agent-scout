import 'server-only';
import { owns } from './auth.ts';
import { parse_fields, type Field } from './fields.ts';
import { is_row_id } from './ids.ts';
import { db, type InvokeDB, type Row } from './invokedb.ts';
import {
    count_by_status,
    item_status,
    parse_answers,
    type ItemStatus,
    type ListInput
} from './lists.ts';
import { TABLE } from './schema.ts';
import { new_webhook_token } from './webhook.ts';

// Reading and writing lists, items and findings in InvokeDB, for the pages and server actions.
// get_lists, get_list and get_item take the signed-in user's id and return nothing (no rows or
// null) for a list that isn't theirs. get_items, add_items and get_findings take the list or item
// those returned, so a page or action can't reach another user's lists by id. The webhook
// functions at the end take no user: lib/list-webhook.ts checks the list's token instead.

export type List = {
    id: string;
    user_id: string;
    name: string;
    brief: string;
    fields: Field[];
    /** The secret in the list's webhook URL; '' when it has none (the URL is off). */
    webhook_token: string;
    created_at: string;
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
    created_at: string;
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
        created_at: str(row.created_at)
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
        created_at: str(row.created_at)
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

/** The user's lists, newest first, with how many items each has by status. */
export async function get_lists(user_id: string, client: InvokeDB = db()): Promise<ListSummary[]> {
    if (!user_id) return [];
    const [rows, items] = await Promise.all([
        client.query_all(TABLE.lists, {
            filters: [{ column: 'user_id', op: 'eq', value: user_id }],
            sort: newest_first
        }),
        client.query_all(TABLE.items, { fields: ['list_id', 'status'] })
    ]);
    // The filter is the database's; the check is ours, so a list never shows up for another user
    const lists = rows.map(to_list).filter(list => owns(user_id, list));
    const by_list = new Map<string, Row[]>();
    for (const item of items) {
        const id = str(item.list_id);
        by_list.set(id, [...(by_list.get(id) ?? []), item]);
    }
    return lists.map(list => {
        const its = by_list.get(list.id) ?? [];
        return { ...list, counts: count_by_status(its), total: its.length };
    });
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

export async function create_list(
    input: ListInput,
    user_id: string,
    client: InvokeDB = db()
): Promise<void> {
    if (!user_id) throw new Error('create_list needs the owner');
    await client.insert(TABLE.lists, [
        {
            user_id,
            name: input.name,
            brief: input.brief,
            fields: JSON.stringify(input.fields),
            webhook_token: new_webhook_token(),
            created_at: new Date().toISOString()
        }
    ]);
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

/** New items for a list (one from get_list), one per input, all with status `new`. */
export async function add_items(
    list: Pick<List, 'id'>,
    inputs: string[],
    client: InvokeDB = db()
): Promise<void> {
    const now = new Date().toISOString();
    await client.insert(
        TABLE.items,
        inputs.map(input => ({
            list_id: list.id,
            input,
            status: 'new',
            created_at: now,
            updated_at: now
        }))
    );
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
 * The scout_users row for a GitHub user, made on their first sign-in; its `_id`. The login is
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

/** A request to a list's webhook with an Idempotency-Key (see scout_webhook_requests). */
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
