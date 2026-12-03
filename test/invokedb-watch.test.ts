import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { encrypt } from '../lib/crypto.ts';
import type { List } from '../lib/data.ts';
import { InvokeDBError, type InvokeDB, type QueryOptions, type Row } from '../lib/invokedb.ts';
import { handle_invokedb_webhook } from '../lib/invokedb-watch.ts';
import { sign_delivery } from '../lib/invokedb-source.ts';

// No live calls: the database is in memory and research is a stub that records the lists it got.

/** An in-memory stand-in for the InvokeDB client: `eq` filters, no sorting. */
function fake_db(tables: Record<string, Row[]> = {}) {
    let next = 100;
    const fake = {
        tables,
        fail_insert: false,
        async query_all(table: string, options: QueryOptions = {}) {
            return (tables[table] ?? []).filter(row =>
                (options.filters ?? []).every(f => f.op === 'eq' && row[f.column] === f.value)
            );
        },
        async insert(table: string, rows: Record<string, unknown>[]) {
            if (fake.fail_insert) throw new InvokeDBError('create: HTTP 503', { status: 503, unsure: true });
            tables[table] ??= [];
            for (const row of rows) tables[table].push({ _id: `i${next++}`, ...row });
        },
        async update(table: string, rows: Row[]) {
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        },
        async delete(table: string, ids: string[]) {
            tables[table] = (tables[table] ?? []).filter(r => !ids.includes(r._id));
        }
    };
    return fake as typeof fake & InvokeDB;
}

const KEY = randomBytes(32);
const SECRET = 'whsec_' + randomBytes(16).toString('hex');
const NOW = 1_780_000_000_000;
const T = Math.floor(NOW / 1000);

function setup(items: Row[] = []) {
    return fake_db({
        docket_lists: [
            {
                _id: 'L1',
                user_id: 'alice',
                name: 'Leads',
                brief: 'b',
                invokedb_table: 'leads',
                invokedb_input_columns: '["company","website"]',
                invokedb_answer_columns: '{}',
                invokedb_key: encrypt('ik_user_key', KEY),
                invokedb_secret: encrypt(SECRET, KEY)
            },
            { _id: 'L2', user_id: 'bob', name: 'Not watching', brief: 'b' }
        ],
        docket_items: items
    });
}

function deps(db: InvokeDB, started: List[] = []) {
    return {
        db,
        now: () => NOW,
        encryption_key: KEY,
        start: async (list: List) => {
            started.push(list);
            return { started: 1 };
        }
    };
}

function delivery(rows: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
    return JSON.stringify({
        id: 'del_1',
        event: 'row.created',
        created_at: new Date(NOW).toISOString(),
        webhook_id: 'wh_1',
        table: { id: 7, name: 'leads' },
        rows,
        ...extra
    });
}

const signed = (body: string, secret = SECRET, t = T) =>
    new Headers({ 'content-type': 'application/json', 'invokedb-signature': sign_delivery(body, secret, t) });

const items_of = (db: ReturnType<typeof fake_db>) => db.tables.docket_items.filter(i => i.list_id === 'L1');

test('a row.created delivery adds one new item per row, remembers the row id and starts research', async () => {
    const db = setup();
    const started: List[] = [];
    const body = delivery([
        { _id: 'r1', company: 'Acme', website: 'acme.com', other: 'x' },
        { _id: 'r2', company: 'Globex', website: null }
    ]);
    const res = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db, started));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { added: 2, skipped: 0, started: 1 });
    assert.deepEqual(
        items_of(db).map(i => [i.input, i.status, i.source_row_id]),
        [
            ['Acme, acme.com', 'new', 'r1'],
            ['Globex', 'new', 'r2']
        ]
    );
    assert.equal(started.length, 1);
    assert.equal(started[0].id, 'L1');
});

test('the same delivery twice adds the items once', async () => {
    const db = setup();
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    await handle_invokedb_webhook(body, signed(body), 'L1', deps(db));
    const again = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db));
    assert.equal(again.status, 200);
    assert.equal(again.body.added, 0);
    assert.equal(items_of(db).length, 1);
});

test('two deliveries of the same rows at once end up as one item per row', async () => {
    const db = setup();
    const body = delivery([{ _id: 'r1', company: 'Acme' }, { _id: 'r2', company: 'Globex' }]);
    const [a, b] = await Promise.all([
        handle_invokedb_webhook(body, signed(body), 'L1', deps(db)),
        handle_invokedb_webhook(body, signed(body), 'L1', deps(db))
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(items_of(db).map(i => i.source_row_id).sort(), ['r1', 'r2']);
});

test('a row already an item is skipped, a row without item text is skipped', async () => {
    const db = setup([{ _id: 'i1', list_id: 'L1', input: 'Acme', status: 'done', source_row_id: 'r1' }]);
    const body = delivery([
        { _id: 'r1', company: 'Acme' },
        { _id: 'r2', company: '', website: null },
        { _id: 'r3', company: 'Initech' }
    ]);
    const res = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db));
    assert.deepEqual(res.body, { added: 1, skipped: 1, started: 1 });
    assert.deepEqual(items_of(db).map(i => i.source_row_id), ['r1', 'r3']);
});

test('a bad signature, a stale one and a missing one are refused and add nothing', async () => {
    const db = setup();
    const started: List[] = [];
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    const cases: [Headers, number][] = [
        [signed(body, 'another-secret'), 401],
        [signed(body, SECRET, T - 301), 401],
        [signed(body, SECRET, T + 400), 401],
        [new Headers({ 'invokedb-signature': `t=${T},v1=${'0'.repeat(64)}` }), 401],
        [new Headers(), 401]
    ];
    for (const [headers, status] of cases) {
        const res = await handle_invokedb_webhook(body, headers, 'L1', deps(db, started));
        assert.equal(res.status, status);
    }
    // A body changed after signing
    const tampered = delivery([{ _id: 'r9', company: 'Evil' }]);
    assert.equal((await handle_invokedb_webhook(tampered, signed(body), 'L1', deps(db, started))).status, 401);
    assert.equal(items_of(db).length, 0);
    assert.equal(started.length, 0);
});

test("a list that doesn't watch a table, or doesn't exist, is refused", async () => {
    const db = setup();
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    assert.equal((await handle_invokedb_webhook(body, signed(body), 'L2', deps(db))).status, 401);
    assert.equal((await handle_invokedb_webhook(body, signed(body), 'nope', deps(db))).status, 401);
    assert.equal(db.tables.docket_items.length, 0);
});

test('a ping, other events and another table are answered 200 and add nothing', async () => {
    const db = setup();
    const started: List[] = [];
    const bodies = [
        JSON.stringify({ id: 'p', event: 'ping', created_at: '', webhook_id: 'w', table: null, rows: [] }),
        delivery([{ _id: 'r1', company: 'Acme' }], { event: 'row.updated' }),
        delivery([{ _id: 'r1', company: 'Acme' }], { event: 'row.deleted' }),
        delivery([{ _id: 'r1', company: 'Acme' }], { table: { id: 8, name: 'other' } })
    ];
    for (const body of bodies) {
        const res = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db, started));
        assert.equal(res.status, 200, body);
    }
    assert.equal(db.tables.docket_items.length, 0);
    assert.equal(started.length, 0);
});

test('a signed body that is not a delivery is a 400', async () => {
    const db = setup();
    const body = 'not json';
    assert.equal((await handle_invokedb_webhook(body, signed(body), 'L1', deps(db))).status, 400);
});

test('a database failure is a 503, so InvokeDB delivers it again', async () => {
    const db = setup();
    db.fail_insert = true;
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    const res = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db));
    assert.equal(res.status, 503);
    db.fail_insert = false;
    const again = await handle_invokedb_webhook(body, signed(body), 'L1', deps(db));
    assert.equal(again.status, 200);
    assert.equal(items_of(db).length, 1);
});

test('research that fails to start still answers 200: the items wait as new', async () => {
    const db = setup();
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    const res = await handle_invokedb_webhook(body, signed(body), 'L1', {
        ...deps(db),
        start: async () => {
            throw new Error('anthropic down');
        }
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.started, 0);
    assert.equal(items_of(db)[0].status, 'new');
});

test('a secret stored under another encryption key is a 500 and adds nothing', async () => {
    const db = setup();
    const body = delivery([{ _id: 'r1', company: 'Acme' }]);
    const res = await handle_invokedb_webhook(body, signed(body), 'L1', { ...deps(db), encryption_key: randomBytes(32) });
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes(SECRET));
    assert.equal(db.tables.docket_items.length, 0);
});
