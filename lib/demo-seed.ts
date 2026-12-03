// The demo's sample data (See the demo): checking it, and writing it to the app's InvokeDB as the
// shared demo user's lists. Run by scripts/seed-demo.mjs with the app's key; the data is fixed,
// hand-written in scripts/demo-data.json, never produced by research. Pure logic plus the writes
// through the client it's given, so tests run it against an in-memory database. No `server-only`:
// the script imports it.

import { field_errors, type Field } from './fields.ts';
import { count_by_status, ITEM_STATUSES, type ItemStatus } from './lists.ts';
import { TABLE } from './schema.ts';

export type DemoFinding = {
    claim: string;
    source_url: string;
    source_title: string;
    quote: string;
    confidence: 'high' | 'medium' | 'low';
};
export type DemoItem = {
    input: string;
    status: ItemStatus;
    summary?: string;
    answers?: Record<string, unknown>;
    error?: string;
    cost_usd?: number;
    findings?: DemoFinding[];
};
export type DemoList = { name: string; brief: string; fields: Field[]; items: DemoItem[] };
export type DemoData = { login: string; lists: DemoList[] };

/** The parts of lib/invokedb.ts InvokeDB the seed uses. */
export interface SeedClient {
    query_all(
        table: string,
        options?: {
            filters?: { column: string; op: string; value: unknown }[];
            sort?: { column: string; dir: 'asc' | 'desc' }[];
        }
    ): Promise<({ _id: string } & Record<string, unknown>)[]>;
    insert(table: string, rows: Record<string, unknown>[]): Promise<void>;
    update(table: string, rows: ({ _id: string } & Record<string, unknown>)[]): Promise<void>;
    delete(table: string, ids: string[]): Promise<void>;
}

const CONFIDENCES = new Set(['high', 'medium', 'low']);

/** What's wrong with the demo data, if anything ([] when it's fine). */
export function demo_data_errors(data: DemoData): string[] {
    const errors: string[] = [];
    if (!data?.login?.trim()) errors.push('login is missing');
    if (!Array.isArray(data?.lists) || !data.lists.length) return [...errors, 'no lists'];
    const names = new Set<string>();
    for (const list of data.lists) {
        const at = `list "${list.name}"`;
        if (!list.name?.trim()) errors.push('a list has no name');
        if (names.has(list.name)) errors.push(`${at} appears twice`);
        names.add(list.name);
        if (!list.brief?.trim()) errors.push(`${at} has no brief`);
        errors.push(...field_errors(list.fields ?? []).map(e => `${at}: ${e}`));
        const fields = new Set((list.fields ?? []).map(f => f.name));
        const inputs = new Set<string>();
        for (const item of list.items ?? []) {
            const it = `${at}, item "${item.input}"`;
            if (!item.input?.trim()) errors.push(`${at} has an item with no text`);
            if (inputs.has(item.input)) errors.push(`${it} appears twice`);
            inputs.add(item.input);
            if (!ITEM_STATUSES.includes(item.status)) errors.push(`${it} has status "${item.status}"`);
            if (item.status === 'done' && !item.summary?.trim()) errors.push(`${it} is done with no summary`);
            if (item.status === 'failed' && !item.error?.trim()) errors.push(`${it} failed with no error`);
            if (item.status !== 'done' && (item.findings?.length || item.summary)) {
                errors.push(`${it} has findings but isn't done`);
            }
            for (const name of Object.keys(item.answers ?? {})) {
                if (!fields.has(name)) errors.push(`${it} answers "${name}", which isn't a field`);
            }
            for (const f of item.findings ?? []) {
                if (!f.claim?.trim()) errors.push(`${it} has a finding with no claim`);
                if (!CONFIDENCES.has(f.confidence)) errors.push(`${it} has a finding with confidence "${f.confidence}"`);
                try {
                    if (new URL(f.source_url).protocol !== 'https:') throw new Error();
                } catch {
                    errors.push(`${it} has a finding whose source isn't an https URL`);
                }
            }
        }
        if (!list.items?.length) errors.push(`${at} has no items`);
    }
    return errors;
}

/** A time `minutes` before `now`, as ISO text. */
const before = (now: number, minutes: number) => new Date(now - minutes * 60_000).toISOString();

/**
 * Makes the demo user (`demo` 1, github_id 0) if there's none, deletes everything its lists hold,
 * and writes `data` as its lists, items and findings. Rerunning it resets the demo to `data`. Only
 * the demo user's rows are touched. The lists have no webhook token and watch no table; their
 * counts are saved with them, so viewing them writes nothing. Returns the demo user's id.
 */
export async function seed_demo(
    client: SeedClient,
    data: DemoData,
    now = Date.now(),
    log: (line: string) => void = () => {}
): Promise<string> {
    const errors = demo_data_errors(data);
    if (errors.length) throw new Error(`The demo data is not valid: ${errors.join('; ')}`);

    // 1. The demo user, made once
    const find_user = async () =>
        (
            await client.query_all(TABLE.users, {
                filters: [{ column: 'demo', op: 'eq', value: 1 }],
                sort: [{ column: 'created_at', dir: 'asc' }]
            })
        ).find(row => row.demo === 1);
    let user = await find_user();
    if (!user) {
        await client.insert(TABLE.users, [
            { github_id: 0, login: data.login, demo: 1, created_at: new Date(now).toISOString() }
        ]);
        user = await find_user();
        if (!user) throw new Error('the demo user was not found after saving it');
        log(`made the demo user ${user._id}`);
    } else if (user.login !== data.login) {
        await client.update(TABLE.users, [{ _id: user._id, login: data.login }]);
    }
    const user_id = user._id;

    // 2. Everything the demo user's lists hold, deleted
    const by = (column: string, value: string) => ({ filters: [{ column, op: 'eq', value }] });
    const old_lists = (await client.query_all(TABLE.lists, by('user_id', user_id))).filter(
        row => row.user_id === user_id
    );
    for (const list of old_lists) {
        const items = (await client.query_all(TABLE.items, by('list_id', list._id))).filter(
            row => row.list_id === list._id
        );
        for (const item of items) {
            const findings = (await client.query_all(TABLE.findings, by('item_id', item._id))).filter(
                row => row.item_id === item._id
            );
            await client.delete(TABLE.findings, findings.map(row => row._id));
        }
        await client.delete(TABLE.items, items.map(row => row._id));
        const discoveries = (await client.query_all(TABLE.discoveries, by('list_id', list._id))).filter(
            row => row.list_id === list._id
        );
        for (const discovery of discoveries) {
            const claims = (
                await client.query_all(TABLE.discovery_claims, by('discovery_id', discovery._id))
            ).filter(row => row.discovery_id === discovery._id);
            await client.delete(TABLE.discovery_claims, claims.map(row => row._id));
        }
        await client.delete(TABLE.discoveries, discoveries.map(row => row._id));
        const requests = (await client.query_all(TABLE.webhook_requests, by('list_id', list._id))).filter(
            row => row.list_id === list._id
        );
        await client.delete(TABLE.webhook_requests, requests.map(row => row._id));
    }
    await client.delete(TABLE.lists, old_lists.map(row => row._id));
    if (old_lists.length) log(`deleted ${old_lists.length} old demo list(s)`);

    // 3. The lists, the first one newest (the home page shows the newest first)
    const counted_at = new Date(now).toISOString();
    await client.insert(
        TABLE.lists,
        data.lists.map((list, i) => ({
            user_id,
            name: list.name,
            brief: list.brief,
            fields: JSON.stringify(list.fields),
            webhook_token: '',
            demo: 1,
            created_at: before(now, 60 * 24 * (i + 1)),
            item_counts: JSON.stringify(count_by_status(list.items)),
            counted_at
        }))
    );
    const lists = (await client.query_all(TABLE.lists, by('user_id', user_id))).filter(
        row => row.user_id === user_id
    );

    // 4. Each list's items, the first one newest, then their findings
    for (const list of data.lists) {
        const list_id = lists.find(row => row.name === list.name)?._id;
        if (!list_id) throw new Error(`the demo list "${list.name}" was not found after saving it`);
        const n = list.items.length;
        await client.insert(
            TABLE.items,
            list.items.map((item, i) => ({
                list_id,
                input: item.input,
                status: item.status,
                summary: item.summary ?? '',
                answers: JSON.stringify(item.answers ?? {}),
                error: item.error ?? '',
                cost_usd: item.cost_usd,
                created_at: before(now, 60 + (n - i)),
                updated_at: before(now, 30 + (n - i))
            }))
        );
        const saved = (await client.query_all(TABLE.items, by('list_id', list_id))).filter(
            row => row.list_id === list_id
        );
        const findings = list.items.flatMap(item => {
            const item_id = saved.find(row => row.input === item.input)?._id;
            if (!item_id) throw new Error(`the demo item "${item.input}" was not found after saving it`);
            return (item.findings ?? []).map((f, i) => ({
                item_id,
                claim: f.claim,
                source_url: f.source_url,
                source_title: f.source_title,
                quote: f.quote,
                confidence: f.confidence,
                created_at: before(now, 30 - i / 10)
            }));
        });
        if (findings.length) await client.insert(TABLE.findings, findings);
        log(`"${list.name}": ${n} items, ${findings.length} findings`);
    }
    return user_id;
}
