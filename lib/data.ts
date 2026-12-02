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

// Reading and writing lists, items and findings in InvokeDB, for the pages and server actions.
// get_lists, get_list and get_item take the signed-in user's id and return nothing (no rows or
// null) for a list that isn't theirs. get_items, add_items and get_findings take the list or item
// those returned, so a page or action can't reach another user's lists by id.

export type List = {
    id: string;
    user_id: string;
    name: string;
    brief: string;
    fields: Field[];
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
