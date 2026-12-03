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
    upsert_user
} from '../lib/data.ts';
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
        scout_lists: [
            { _id: L1, user_id: 'alice', name: 'Alice list', brief: 'b', created_at: '2026-01-02' },
            { _id: L2, user_id: 'bob', name: 'Bob list', brief: 'b', created_at: '2026-01-03' },
            { _id: L3, name: 'Old list without an owner', brief: 'b', created_at: '2026-01-01' }
        ],
        scout_items: [
            { _id: I1, list_id: L1, input: 'Acme', status: 'done', created_at: '2026-01-02' },
            { _id: I2, list_id: L2, input: 'Globex', status: 'new', created_at: '2026-01-03' },
            { _id: I3, list_id: L3, input: 'Initech', status: 'new', created_at: '2026-01-01' }
        ],
        scout_findings: [{ _id: 'F1', item_id: I1, claim: 'c', created_at: '2026-01-02' }]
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
    db.query_all = (async () => db.tables.scout_lists) as typeof db.query_all; // ignores filters
    const lists = await get_lists('alice', db);
    assert.deepEqual(
        lists.map(l => l.id),
        [L1]
    );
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
    db.tables.scout_items.push({ _id: MISSING, list_id: 'L1', input: 'Bad', status: 'new' });
    const lists_queried: unknown[] = [];
    const query_all = db.query_all;
    db.query_all = (async (table: string, options?: QueryOptions) => {
        if (table === 'scout_lists') lists_queried.push(options);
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
    await create_list({ name: 'New', brief: 'b', fields: [] }, 'alice', db);
    const saved = db.tables.scout_lists.find(l => l.name === 'New');
    assert.equal(saved?.user_id, 'alice');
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
    assert.equal(db.tables.scout_users.length, 1);
    assert.equal(await upsert_user({ github_id: 42, login: 'octocat' }, db), id);
    assert.equal(db.tables.scout_users.length, 1);
    assert.equal(await upsert_user({ github_id: 42, login: 'octo-renamed' }, db), id);
    assert.equal(db.tables.scout_users[0].login, 'octo-renamed');
    const other = await upsert_user({ github_id: 7, login: 'hubot' }, db);
    assert.notEqual(other, id);
});
