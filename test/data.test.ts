import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import {
    add_items,
    create_list,
    get_findings,
    get_item,
    get_items,
    get_list,
    get_lists,
    update_item,
    upsert_user
} from '../lib/data.ts';
import { InvokeDB as InvokeDBClient } from '../lib/invokedb.ts';
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';

/** An in-memory stand-in for the InvokeDB client: `eq` filters and one sort column. */
function fake_db(tables: Record<string, Row[]> = {}) {
    let next = 1;
    const fake = {
        tables,
        async query_all(table: string, options: QueryOptions = {}) {
            let rows = (tables[table] ?? []).filter(row =>
                (options.filters ?? []).every(f => f.op === 'eq' && row[f.column] === f.value)
            );
            const [sort] = options.sort ?? [];
            if (sort) {
                rows = [...rows].sort((a, b) => {
                    const c = String(a[sort.column]).localeCompare(String(b[sort.column]));
                    return sort.dir === 'desc' ? -c : c;
                });
            }
            return rows;
        },
        async insert(table: string, rows: Record<string, unknown>[]) {
            tables[table] ??= [];
            for (const row of rows) tables[table].push({ _id: `new${next++}`, ...row });
        },
        async update(table: string, rows: Row[]) {
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        }
    };
    return fake as typeof fake & InvokeDB;
}

// Row ids look like InvokeDB's: 24 hex characters
const L1 = '64b000000000000000000001';
const L2 = '64b000000000000000000002';
const L3 = '64b000000000000000000003';
const I1 = '64c000000000000000000001';
const I2 = '64c000000000000000000002';
const I3 = '64c000000000000000000003';
const MISSING = '64d000000000000000000000';

function two_users() {
    return fake_db({
        docket_lists: [
            { _id: L1, user_id: 'alice', name: 'Alice list', brief: 'b', created_at: '2026-01-02' },
            { _id: L2, user_id: 'bob', name: 'Bob list', brief: 'b', created_at: '2026-01-03' },
            { _id: L3, name: 'Old list without an owner', brief: 'b', created_at: '2026-01-01' }
        ],
        docket_items: [
            { _id: I1, list_id: L1, input: 'Acme', status: 'done', created_at: '2026-01-02' },
            { _id: I2, list_id: L2, input: 'Globex', status: 'new', created_at: '2026-01-03' },
            { _id: I3, list_id: L3, input: 'Initech', status: 'new', created_at: '2026-01-01' }
        ],
        docket_findings: [{ _id: 'F1', item_id: I1, claim: 'c', created_at: '2026-01-02' }]
    });
}

/** A client that fails the test if it's called at all. */
function no_db(): InvokeDB {
    const fail = async () => assert.fail('InvokeDB was called');
    return { query_all: fail, insert: fail, update: fail } as unknown as InvokeDB;
}

test("get_lists returns only the user's own lists", async () => {
    const db = two_users();
    const alice = await get_lists('alice', db);
    assert.deepEqual(
        alice.map(l => l.id),
        [L1]
    );
    assert.equal(alice[0].total, 1);
    assert.equal(alice[0].counts.done, 1);
    assert.deepEqual(
        (await get_lists('bob', db)).map(l => l.id),
        [L2]
    );
    assert.deepEqual(await get_lists('', db), []);
});

test("get_lists drops a row the database returned for another user", async () => {
    const db = two_users();
    db.query_all = (async () => db.tables.docket_lists) as typeof db.query_all; // ignores filters
    const lists = await get_lists('alice', db);
    assert.deepEqual(
        lists.map(l => l.id),
        [L1]
    );
});

/** Records every docket_items query get_lists makes, on top of a fake_db. */
function spy_items_queries(db: ReturnType<typeof fake_db>) {
    const queries: QueryOptions[] = [];
    const query_all = db.query_all;
    db.query_all = (async (table: string, options: QueryOptions = {}) => {
        if (table === 'docket_items') queries.push(options);
        return query_all(table, options);
    }) as typeof db.query_all;
    return queries;
}

const COUNTS = (n: number, r: number, d: number, f: number) =>
    JSON.stringify({ new: n, queued: 0, researching: r, done: d, failed: f });

test('get_lists counts a list without stored counts from its own items only, and saves them', async () => {
    const db = two_users();
    db.tables.docket_items.push(
        { _id: 'I4', list_id: L1, input: 'Hooli', status: 'odd' },
        { _id: 'I5', list_id: L1, input: 'Pied Piper', status: 'failed' }
    );
    const queries = spy_items_queries(db);
    const [list] = await get_lists('alice', db);
    // Same output as before: an unknown status counts as new, and the total is every item
    assert.deepEqual(list.counts, { new: 1, queued: 0, researching: 0, done: 1, failed: 1 });
    assert.equal(list.total, 3);
    // Only the list's items were read, never the whole table
    assert.deepEqual(
        queries.map(q => q.filters),
        [[{ column: 'list_id', op: 'eq', value: L1 }]]
    );
    const saved = db.tables.docket_lists.find(l => l._id === L1);
    assert.equal(saved?.item_counts, COUNTS(1, 0, 1, 1));
    assert.ok(Date.now() - Date.parse(String(saved?.counted_at)) < 5_000);

    // Next time the stored counts are used: no items are read at all
    const [again] = await get_lists('alice', db);
    assert.deepEqual(again.counts, list.counts);
    assert.equal(again.total, 3);
    assert.equal(queries.length, 1);
});

test('get_lists uses current stored counts and recounts only the lists whose items changed', async () => {
    const db = two_users();
    const counted_at = new Date(Date.now() - 60_000).toISOString();
    db.tables.docket_lists.push({
        _id: '64b000000000000000000004',
        user_id: 'alice',
        name: 'Alice second list',
        brief: 'b',
        created_at: '2026-01-04',
        item_counts: COUNTS(0, 0, 7, 0),
        counted_at
    });
    Object.assign(db.tables.docket_lists[0], {
        item_counts: COUNTS(5, 0, 0, 0), // out of date: the items changed after it was counted
        counted_at,
        items_changed_at: new Date().toISOString()
    });
    const queries = spy_items_queries(db);
    const lists = await get_lists('alice', db);
    assert.deepEqual(
        lists.map(l => [l.name, l.counts.new, l.counts.done, l.total]),
        [
            ['Alice second list', 0, 7, 7],
            ['Alice list', 0, 1, 1]
        ]
    );
    assert.deepEqual(
        queries.map(q => q.filters?.[0]?.value),
        [L1]
    );
});

test('get_lists shows the counts even when saving them fails', async () => {
    const db = two_users();
    db.update = async () => {
        throw new Error('HTTP 503');
    };
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
        const [list] = await get_lists('alice', db);
        assert.equal(list.counts.done, 1);
    } finally {
        console.error = error;
    }
    assert.equal(errors.length, 1);
});

test('adding items or changing a status marks the list changed; other changes do not', async () => {
    const db = two_users();
    const list = db.tables.docket_lists[0];
    const marked = () => list.items_changed_at;
    await get_lists('alice', db); // store counts
    assert.equal(marked(), undefined);

    await add_items({ id: L1 }, ['Hooli'], db);
    const after_add = marked();
    assert.ok(after_add);
    assert.equal((await get_lists('alice', db))[0].counts.new, 1);

    delete list.items_changed_at;
    await get_lists('alice', db);
    await update_item({ id: I1, list_id: L1 }, { cost_usd: 1.5 }, db);
    assert.equal(marked(), undefined);
    await update_item({ id: I1, list_id: L1 }, { status: 'failed', error: 'x' }, db);
    assert.ok(marked());
    const [after] = await get_lists('alice', db);
    assert.deepEqual(after.counts, { new: 1, queued: 0, researching: 0, done: 0, failed: 1 });
    assert.equal(after.total, 2);
});

test('items saved by an insert that failed part-way still mark the list changed', async () => {
    const db = two_users();
    db.insert = async () => {
        throw new Error('HTTP 502');
    };
    await assert.rejects(add_items({ id: L1 }, ['Hooli'], db));
    assert.ok(db.tables.docket_lists[0].items_changed_at);
});

test('a failed mark is logged and does not fail the saved change', async () => {
    const db = two_users();
    const update = db.update;
    db.update = (async (table: string, rows: Row[]) => {
        if (table === 'docket_lists') throw new Error('HTTP 503');
        return update(table, rows);
    }) as typeof db.update;
    const errors: unknown[][] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
        await update_item({ id: I1, list_id: L1 }, { status: 'failed' }, db);
        await add_items({ id: L1 }, ['Hooli'], db);
    } finally {
        console.error = error;
    }
    assert.equal(db.tables.docket_items[0].status, 'failed');
    assert.equal(errors.length, 2);
});

test('through the real client, the home page reads only the counts it needs', async () => {
    const counted_at = new Date(Date.now() - 60_000).toISOString();
    const lists = [
        {
            _id: L1,
            user_id: 'alice',
            name: 'Counted',
            brief: 'b',
            created_at: '2026-01-02',
            item_counts: COUNTS(2, 1, 40, 3),
            counted_at
        },
        { _id: L2, user_id: 'alice', name: 'Never counted', brief: 'b', created_at: '2026-01-01' }
    ];
    const requests: { url: string; body: unknown }[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url: String(url), body });
        const u = String(url);
        const page = (data: unknown[]) => new Response(JSON.stringify({ data, next_cursor: null }));
        if (u.endsWith('/query?table=docket_lists')) return page(lists);
        if (u.endsWith('/query?table=docket_items')) {
            return page([
                { _id: 'a', list_id: L2, status: 'done' },
                { _id: 'b', list_id: L2, status: 'new' }
            ]);
        }
        if (u.endsWith('/update?table=docket_lists')) return new Response('{}');
        throw new Error(`unexpected ${u}`);
    }) as typeof globalThis.fetch;
    const client = new InvokeDBClient({ base: 'https://db.example', key: 'k', fetch });

    const got = await get_lists('alice', client);
    assert.deepEqual(
        got.map(l => [l.name, l.counts, l.total]),
        [
            ['Counted', { new: 2, queued: 0, researching: 1, done: 40, failed: 3 }, 46],
            ['Never counted', { new: 1, queued: 0, researching: 0, done: 1, failed: 0 }, 2]
        ]
    );
    const items = requests.filter(r => r.url.endsWith('table=docket_items'));
    assert.equal(items.length, 1);
    assert.deepEqual((items[0].body as QueryOptions).filters, [
        { column: 'list_id', op: 'eq', value: L2 }
    ]);
    const updates = requests.filter(r => r.url.includes('/update?'));
    assert.equal(updates.length, 1);
    const [saved] = updates[0].body as Row[];
    assert.equal(saved._id, L2);
    assert.equal(saved.item_counts, COUNTS(1, 0, 1, 0));
    assert.equal(requests.length, 3);
});

test("get_list gives a user their own list and nobody else's", async () => {
    const db = two_users();
    assert.equal((await get_list(L1, 'alice', db))?.name, 'Alice list');
    assert.equal(await get_list(L2, 'alice', db), null);
    assert.equal(await get_list(L1, 'bob', db), null);
    assert.equal(await get_list(L3, 'alice', db), null); // no owner: nobody's
    assert.equal(await get_list(MISSING, 'alice', db), null);
    assert.equal(await get_list(L1, '', db), null);
});

test("get_item gives an item only to the owner of its list", async () => {
    const db = two_users();
    assert.equal((await get_item(I1, 'alice', db))?.input, 'Acme');
    assert.equal(await get_item(I1, 'bob', db), null);
    assert.equal(await get_item(I2, 'alice', db), null);
    assert.equal(await get_item(I3, 'alice', db), null);
    assert.equal(await get_item(MISSING, 'alice', db), null);
});

test('get_list and get_item read a malformed id as missing without calling InvokeDB', async () => {
    for (const id of ['', 'abc', 'x', L1.slice(1), `${L1}0`, 'g'.repeat(24), ` ${L1.slice(1)}`]) {
        assert.equal(await get_list(id, 'alice', no_db()), null, `list ${JSON.stringify(id)}`);
        assert.equal(await get_item(id, 'alice', no_db()), null, `item ${JSON.stringify(id)}`);
    }
});

test("get_item doesn't look up a malformed list id stored on the item", async () => {
    const db = two_users();
    db.tables.docket_items.push({ _id: MISSING, list_id: 'L1', input: 'Bad', status: 'new' });
    const lists_queried: unknown[] = [];
    const query_all = db.query_all;
    db.query_all = (async (table: string, options?: QueryOptions) => {
        if (table === 'docket_lists') lists_queried.push(options);
        return query_all(table, options);
    }) as typeof db.query_all;
    assert.equal(await get_item(MISSING, 'alice', db), null);
    assert.deepEqual(lists_queried, []);
});

test('items, new items and findings follow the checked list or item', async () => {
    const db = two_users();
    const list = await get_list(L1, 'alice', db);
    assert.ok(list);
    await add_items(list, ['Hooli'], db);
    assert.deepEqual(
        (await get_items(list, db)).map(i => i.input).sort(),
        ['Acme', 'Hooli']
    );
    const item = await get_item(I1, 'alice', db);
    assert.ok(item);
    assert.deepEqual(
        (await get_findings(item, db)).map(f => f.id),
        ['F1']
    );
});

test('create_list saves the owner', async () => {
    const db = two_users();
    const id = await create_list({ name: 'New', brief: 'b', fields: [] }, 'alice', db);
    const saved = db.tables.docket_lists.find(l => l.name === 'New');
    assert.equal(saved?.user_id, 'alice');
    assert.equal(id, saved?._id, 'the new list is found again by its token');
    // Every new list gets its own webhook token
    assert.match(String(saved?.webhook_token), /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(
        (await get_lists('alice', db)).map(l => l.name).sort(),
        ['Alice list', 'New']
    );
    assert.deepEqual(
        (await get_lists('bob', db)).map(l => l.name),
        ['Bob list']
    );
    await assert.rejects(create_list({ name: 'x', brief: 'b', fields: [] }, '', db));
});

test('upsert_user makes the user once and keeps the login current', async () => {
    const db = fake_db();
    const id = await upsert_user({ github_id: 42, login: 'octocat' }, db);
    assert.equal(db.tables.docket_users.length, 1);
    assert.equal(await upsert_user({ github_id: 42, login: 'octocat' }, db), id);
    assert.equal(db.tables.docket_users.length, 1);
    assert.equal(await upsert_user({ github_id: 42, login: 'octo-renamed' }, db), id);
    assert.equal(db.tables.docket_users[0].login, 'octo-renamed');
    const other = await upsert_user({ github_id: 7, login: 'hubot' }, db);
    assert.notEqual(other, id);
});
