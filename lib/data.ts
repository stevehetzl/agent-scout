import 'server-only';
import { parse_fields, type Field } from './fields.ts';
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

export type List = { id: string; name: string; brief: string; fields: Field[]; created_at: string };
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

/** Every list, newest first, with how many items it has by status. */
export async function get_lists(client: InvokeDB = db()): Promise<ListSummary[]> {
    const [lists, items] = await Promise.all([
        client.query_all(TABLE.lists, { sort: newest_first }),
        client.query_all(TABLE.items, { fields: ['list_id', 'status'] })
    ]);
    const by_list = new Map<string, Row[]>();
    for (const item of items) {
        const id = str(item.list_id);
        by_list.set(id, [...(by_list.get(id) ?? []), item]);
    }
    return lists.map(row => {
        const its = by_list.get(row._id) ?? [];
        return { ...to_list(row), counts: count_by_status(its), total: its.length };
    });
}

export async function get_list(id: string, client: InvokeDB = db()): Promise<List | null> {
    const [row] = await client.query_all(TABLE.lists, { filters: by_id(id) });
    return row ? to_list(row) : null;
}

export async function create_list(input: ListInput, client: InvokeDB = db()): Promise<void> {
    await client.insert(TABLE.lists, [
        {
            name: input.name,
            brief: input.brief,
            fields: JSON.stringify(input.fields),
            created_at: new Date().toISOString()
        }
    ]);
}

/** A list's items, newest first. */
export async function get_items(list_id: string, client: InvokeDB = db()): Promise<Item[]> {
    const rows = await client.query_all(TABLE.items, {
        filters: [{ column: 'list_id', op: 'eq', value: list_id }],
        sort: newest_first
    });
    return rows.map(to_item);
}

export async function get_item(id: string, client: InvokeDB = db()): Promise<Item | null> {
    const [row] = await client.query_all(TABLE.items, { filters: by_id(id) });
    return row ? to_item(row) : null;
}

/** New items for a list, one per input, all with status `new`. */
export async function add_items(
    list_id: string,
    inputs: string[],
    client: InvokeDB = db()
): Promise<void> {
    const now = new Date().toISOString();
    await client.insert(
        TABLE.items,
        inputs.map(input => ({
            list_id,
            input,
            status: 'new',
            created_at: now,
            updated_at: now
        }))
    );
}

export async function get_findings(item_id: string, client: InvokeDB = db()): Promise<Finding[]> {
    const rows = await client.query_all(TABLE.findings, {
        filters: [{ column: 'item_id', op: 'eq', value: item_id }],
        sort: [{ column: 'created_at', dir: 'asc' }]
    });
    return rows.map(to_finding);
}
