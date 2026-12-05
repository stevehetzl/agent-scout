import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { get_list } from '../lib/data.ts';
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';
import { start_next_batch } from '../lib/research.ts';
import { switch_runner } from '../lib/runner-switch.ts';

// Switching a list's runner with the database in memory: no live calls.

const OLD = '64b000000000000000000001'; // made before runners: no `runner`, reads as managed
const LOCAL = '64b000000000000000000002';
const BOBS = '64b000000000000000000003';

const ALICE = { id: 'alice', login: 'alice' };
const BOB = { id: 'bob', login: 'bob' };
const MANAGED_LOGINS = 'alice';

function fake_db() {
    const tables: Record<string, Row[]> = {
        docket_users: [
            { _id: 'alice', login: 'alice' },
            { _id: 'bob', login: 'bob' }
        ],
        docket_lists: [
            { _id: OLD, user_id: 'bob', name: 'Old', brief: 'b', fields: '[]' },
            { _id: LOCAL, user_id: 'alice', name: 'Local', brief: 'b', fields: '[]', runner: 'local' },
            { _id: BOBS, user_id: 'bob', name: 'Local', brief: 'b', fields: '[]', runner: 'local' }
        ],
        docket_items: [
            { _id: 'o1', list_id: OLD, input: 'A', status: 'new', created_at: '1' },
            { _id: 'o2', list_id: OLD, input: 'B', status: 'new', created_at: '2' },
            { _id: 'o3', list_id: OLD, input: 'C', status: 'researching', session_id: 'sesn_1', created_at: '3' },
            { _id: 'o4', list_id: OLD, input: 'D', status: 'done', created_at: '4' },
            { _id: 'l1', list_id: LOCAL, input: 'E', status: 'queued', created_at: '1' },
            { _id: 'l2', list_id: LOCAL, input: 'F', status: 'researching', session_id: 'runner:c1', created_at: '2' },
            { _id: 'l3', list_id: LOCAL, input: 'G', status: 'failed', created_at: '3' },
            { _id: 'b1', list_id: BOBS, input: 'H', status: 'queued', created_at: '1' }
        ]
    };
    const fake = {
        tables,
        writes: 0,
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
        async insert() {
            throw new Error('nothing is inserted');
        },
        async update(table: string, rows: Row[]) {
            fake.writes++;
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        },
        async delete() {
            throw new Error('nothing is deleted');
        }
    };
    return fake as typeof fake & InvokeDB;
}

const statuses = (db: ReturnType<typeof fake_db>, list_id: string) =>
    Object.fromEntries(db.tables.docket_items.filter(r => r.list_id === list_id).map(r => [r._id, r.status]));
const runner_of = (db: ReturnType<typeof fake_db>, list_id: string) =>
    db.tables.docket_lists.find(r => r._id === list_id)!.runner;

test("an old list of an owner without the app's key can't be researched until it's switched", async () => {
    const db = fake_db();
    const list = (await get_list(OLD, 'bob', db))!;
    assert.equal(list.runner, 'managed');
    const env = { DOCKET_MANAGED_LOGINS: MANAGED_LOGINS };
    assert.equal((await start_next_batch(list, { db, env })).not_allowed, true);
});

test('switching to the runner queues the new items and leaves the others alone', async () => {
    const db = fake_db();
    const result = await switch_runner(OLD, BOB, 'local', MANAGED_LOGINS, db);
    assert.deepEqual(result, { ok: true, runner: 'local', moved: 2, unchanged: false });
    assert.equal(runner_of(db, OLD), 'local');
    assert.deepEqual(statuses(db, OLD), { o1: 'queued', o2: 'queued', o3: 'researching', o4: 'done' });
    // The researching item keeps its session
    assert.equal(db.tables.docket_items.find(r => r._id === 'o3')!.session_id, 'sesn_1');
    // The list's counts are counted again
    assert.ok(db.tables.docket_lists.find(r => r._id === OLD)!.items_changed_at);
});

test('switching to managed puts the queued items back to new and leaves the others alone', async () => {
    const db = fake_db();
    const result = await switch_runner(LOCAL, ALICE, 'managed', MANAGED_LOGINS, db);
    assert.deepEqual(result, { ok: true, runner: 'managed', moved: 1, unchanged: false });
    assert.equal(runner_of(db, LOCAL), 'managed');
    assert.deepEqual(statuses(db, LOCAL), { l1: 'new', l2: 'researching', l3: 'failed' });
    assert.equal(db.tables.docket_items.find(r => r._id === 'l2')!.session_id, 'runner:c1');
});

test("managed is refused to an owner not in DOCKET_MANAGED_LOGINS, and nothing changes", async () => {
    const db = fake_db();
    const result = await switch_runner(BOBS, BOB, 'managed', MANAGED_LOGINS, db);
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.errors[0], /your own runner/);
    // No allow-list at all lets nobody use the app's key
    assert.equal((await switch_runner(BOBS, BOB, 'managed', undefined, db)).ok, false);
    assert.equal(runner_of(db, BOBS), 'local');
    assert.deepEqual(statuses(db, BOBS), { b1: 'queued' });
    assert.equal(db.writes, 0);
});

test("another user's list reads as missing, and a choice must be given", async () => {
    const db = fake_db();
    const theirs = await switch_runner(OLD, ALICE, 'local', MANAGED_LOGINS, db);
    assert.deepEqual(theirs, { ok: false, errors: ['That list no longer exists.'] });
    for (const choice of ['', undefined, 'cloud']) {
        assert.equal((await switch_runner(LOCAL, ALICE, choice, MANAGED_LOGINS, db)).ok, false);
    }
    assert.equal((await switch_runner('nope', ALICE, 'local', MANAGED_LOGINS, db)).ok, false);
    assert.equal(db.writes, 0);
});

test('switching to the runner a list already has saves nothing but stray waiting items', async () => {
    const db = fake_db();
    const same = await switch_runner(LOCAL, ALICE, 'local', MANAGED_LOGINS, db);
    assert.deepEqual(same, { ok: true, runner: 'local', moved: 0, unchanged: true });
    assert.equal(db.writes, 0);
    // A `new` item left on a local list (a switch that failed part-way) is queued by switching again
    db.tables.docket_items.find(r => r._id === 'l1')!.status = 'new';
    const fixed = await switch_runner(LOCAL, ALICE, 'local', MANAGED_LOGINS, db);
    assert.equal(fixed.ok && fixed.moved, 1);
    assert.equal(statuses(db, LOCAL).l1, 'queued');
});
