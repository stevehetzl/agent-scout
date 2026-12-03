import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { handle_list_webhook } from '../lib/list-webhook.ts';
import { InvokeDBError, type InvokeDB, type QueryOptions, type Row } from '../lib/invokedb.ts';
import { new_webhook_token } from '../lib/webhook.ts';

/** An in-memory stand-in for the InvokeDB client: `eq` filters, no sorting. */
function fake_db(tables: Record<string, Row[]> = {}) {
    let next = 1;
    const fake = {
        tables,
        async query_all(table: string, options: QueryOptions = {}) {
            return (tables[table] ?? []).filter(row =>
                (options.filters ?? []).every(f => f.op === 'eq' && row[f.column] === f.value)
            );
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
        },
        async delete(table: string, ids: string[]) {
            tables[table] = (tables[table] ?? []).filter(r => !ids.includes(r._id));
        }
    };
    return fake as typeof fake & InvokeDB;
}

const TOKEN = new_webhook_token();
// add_items stamps rows with the real clock, so the tests' "now" is close to it
const NOW = Date.now();

function setup(items: Row[] = []) {
    return fake_db({
        docket_lists: [
            { _id: 'L1', user_id: 'alice', name: 'Leads', brief: 'b', webhook_token: TOKEN },
            { _id: 'L2', user_id: 'bob', name: 'No URL', brief: 'b' }
        ],
        docket_items: items,
        docket_webhook_requests: []
    });
}

let claims = 0;
const deps = (db: InvokeDB) => ({ db, now: () => NOW, new_claim: () => `claim${++claims}` });

function post(
    body: unknown,
    options: { list?: string; token?: string | null; query?: boolean; headers?: Record<string, string> } = {}
) {
    const { list = 'L1', token = TOKEN, query = false, headers = {} } = options;
    const url = new URL(`https://docket.test/api/lists/${list}/items`);
    const h: Record<string, string> = { 'content-type': 'application/json', ...headers };
    if (token !== null) {
        if (query) url.searchParams.set('token', token);
        else h.authorization = `Bearer ${token}`;
    }
    return new Request(url, {
        method: 'POST',
        headers: h,
        body: typeof body === 'string' ? body : JSON.stringify(body)
    });
}

const items_of = (db: ReturnType<typeof fake_db>, list = 'L1') =>
    db.tables.docket_items.filter(i => i.list_id === list);

test('a POST with the token adds the items as new', async () => {
    const db = setup();
    const res = await handle_list_webhook(post({ items: ['Acme', ' Globex '] }), 'L1', deps(db));
    assert.equal(res.status, 201);
    assert.equal(res.body.added, 2);
    assert.deepEqual(
        items_of(db).map(i => [i.input, i.status]),
        [
            ['Acme', 'new'],
            ['Globex', 'new']
        ]
    );
});

test('the token works in the query string too, and one input is one item', async () => {
    const db = setup();
    const res = await handle_list_webhook(post({ input: 'Acme' }, { query: true }), 'L1', deps(db));
    assert.equal(res.status, 201);
    assert.equal(items_of(db).length, 1);
});

test('a wrong, missing or unknown-list token is 401 and the same answer every time', async () => {
    const db = setup();
    const answers = [
        await handle_list_webhook(post({ input: 'a' }, { token: new_webhook_token() }), 'L1', deps(db)),
        await handle_list_webhook(post({ input: 'a' }, { token: null }), 'L1', deps(db)),
        await handle_list_webhook(post({ input: 'a' }, { token: 'short' }), 'L1', deps(db)),
        // The right token for another list, a list that doesn't exist, a list without a token
        await handle_list_webhook(post({ input: 'a' }), 'L2', deps(db)),
        await handle_list_webhook(post({ input: 'a' }), 'nope', deps(db))
    ];
    for (const res of answers) {
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, answers[0].body);
    }
    assert.equal(db.tables.docket_items.length, 0);
});

test('a list id the database refuses is 401 too, not an error', async () => {
    const db = setup();
    db.query_all = async () => {
        throw new InvokeDBError('query docket_lists: HTTP 400 bad id', { status: 400 });
    };
    const res = await handle_list_webhook(post({ input: 'a' }), '!!', deps(db));
    assert.equal(res.status, 401);
});

test('the database being down is 503, not 401', async () => {
    const db = setup();
    db.query_all = async () => {
        throw new InvokeDBError('query docket_lists: HTTP 502', { status: 502 });
    };
    const res = await handle_list_webhook(post({ input: 'a' }), 'L1', deps(db));
    assert.equal(res.status, 503);
});

test('a body past 64 KB is 413 and adds nothing', async () => {
    const db = setup();
    const big = JSON.stringify({ input: 'x'.repeat(64 * 1024) });
    const res = await handle_list_webhook(post(big), 'L1', deps(db));
    assert.equal(res.status, 413);
    assert.equal(db.tables.docket_items.length, 0);
});

test('a bad body is 400 and adds nothing', async () => {
    const db = setup();
    for (const body of [
        'not json',
        {},
        { items: [] },
        { items: Array(51).fill('a') },
        { input: '' },
        { input: 'x'.repeat(2001) },
        { items: ['ok', 3] }
    ]) {
        const res = await handle_list_webhook(post(body), 'L1', deps(db));
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(typeof res.body.error, 'string');
    }
    assert.equal(db.tables.docket_items.length, 0);
});

test('past 100 items in the last hour is 429 with Retry-After', async () => {
    const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
    const db = setup([
        ...Array.from({ length: 95 }, (_, i) => ({ _id: `R${i}`, list_id: 'L1', created_at: at(30) })),
        // Older than an hour, or another list's: not counted
        ...Array.from({ length: 50 }, (_, i) => ({ _id: `O${i}`, list_id: 'L1', created_at: at(90) })),
        ...Array.from({ length: 50 }, (_, i) => ({ _id: `X${i}`, list_id: 'L9', created_at: at(5) }))
    ]);
    const ok = await handle_list_webhook(post({ items: Array(5).fill('a') }), 'L1', deps(db));
    assert.equal(ok.status, 201);
    const res = await handle_list_webhook(post({ input: 'one more' }), 'L1', deps(db));
    assert.equal(res.status, 429);
    // One more fits once the oldest of the last hour's items (30 minutes old) ages out
    assert.equal(res.headers?.['retry-after'], String(30 * 60));
    assert.equal(items_of(db).length, 150);
});

test('a repeated Idempotency-Key returns the first response and adds nothing', async () => {
    const db = setup();
    const headers = { 'idempotency-key': 'order-42' };
    const first = await handle_list_webhook(post({ items: ['a', 'b'] }, { headers }), 'L1', deps(db));
    assert.equal(first.status, 201);
    const again = await handle_list_webhook(post({ items: ['c'] }, { headers }), 'L1', deps(db));
    assert.equal(again.status, 201);
    assert.deepEqual(again.body, first.body);
    assert.equal(again.headers?.['idempotent-replayed'], 'true');
    assert.equal(items_of(db).length, 2);
    // Another key adds
    const other = await handle_list_webhook(
        post({ items: ['c'] }, { headers: { 'idempotency-key': 'order-43' } }),
        'L1',
        deps(db)
    );
    assert.equal(other.status, 201);
    assert.equal(items_of(db).length, 3);
});

test("a key is per list, and one older than 24 hours doesn't count", async () => {
    const db = setup();
    db.tables.docket_webhook_requests.push(
        {
            _id: 'W1',
            list_id: 'L1',
            key: 'k',
            claim: 'c',
            status: 201,
            response: '{"added":9}',
            created_at: new Date(NOW - 25 * 60 * 60 * 1000).toISOString()
        },
        {
            _id: 'W2',
            list_id: 'L9',
            key: 'k2',
            claim: 'c',
            status: 201,
            response: '{"added":9}',
            created_at: new Date(NOW).toISOString()
        }
    );
    for (const key of ['k', 'k2']) {
        const res = await handle_list_webhook(
            post({ input: 'a' }, { headers: { 'idempotency-key': key } }),
            'L1',
            deps(db)
        );
        assert.equal(res.status, 201);
        assert.equal(res.body.added, 1);
    }
});

test('a key whose first request is still being handled is 409 and adds nothing', async () => {
    const db = setup();
    db.tables.docket_webhook_requests.push({
        _id: 'W1',
        list_id: 'L1',
        key: 'k',
        claim: 'c',
        status: 0,
        created_at: new Date(NOW - 1000).toISOString()
    });
    const res = await handle_list_webhook(
        post({ input: 'a' }, { headers: { 'idempotency-key': 'k' } }),
        'L1',
        deps(db)
    );
    assert.equal(res.status, 409);
    assert.equal(items_of(db).length, 0);
});

test('two requests with the same key at the same time never add the items twice', async () => {
    const db = setup();
    const headers = { 'idempotency-key': 'same' };
    const results = await Promise.all([
        handle_list_webhook(post({ items: ['a', 'b'] }, { headers }), 'L1', deps(db)),
        handle_list_webhook(post({ items: ['a', 'b'] }, { headers }), 'L1', deps(db))
    ]);
    const added = results.filter(r => r.status === 201 && !r.headers?.['idempotent-replayed']);
    assert.ok(added.length <= 1, JSON.stringify(results));
    assert.equal(items_of(db).length, 2 * added.length);
    // The others waited (409) or got the answer back
    for (const other of results.filter(r => !added.includes(r))) {
        assert.ok(
            other.status === 409 || other.headers?.['idempotent-replayed'] === 'true',
            JSON.stringify(other)
        );
    }
    // Only a claim that went on is kept, so trying again with the key adds the items once
    assert.equal(db.tables.docket_webhook_requests.length, added.length);
    const again = await handle_list_webhook(post({ items: ['a', 'b'] }, { headers }), 'L1', deps(db));
    assert.equal(again.status, 201);
    assert.equal(items_of(db).length, 2);
});

test("a claim saved late, with an earlier clock, doesn't add the items again", async () => {
    // Request B takes its time first (earlier created_at), but its claim reaches the database
    // only after request A has saved its own claim, seen it alone and added the items.
    const db = setup();
    const insert = db.insert;
    let release_b!: () => void;
    let b_waiting = false;
    const b_may_insert = new Promise<void>(resolve => (release_b = resolve));
    db.insert = async (table, rows) => {
        if (table === 'docket_webhook_requests' && rows[0]?.claim === 'B') {
            b_waiting = true;
            await b_may_insert;
        }
        return insert(table, rows);
    };
    const headers = { 'idempotency-key': 'late' };
    const b = handle_list_webhook(post({ input: 'x' }, { headers }), 'L1', {
        db,
        now: () => NOW - 5000,
        new_claim: () => 'B'
    });
    // Let B pass its first read and stop at its claim
    for (let i = 0; i < 100 && !b_waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(b_waiting);
    const a =await handle_list_webhook(post({ input: 'x' }, { headers }), 'L1', {
        db,
        now: () => NOW,
        new_claim: () => 'A'
    });
    assert.equal(a.status, 201);
    release_b();
    const b_res = await b;
    assert.equal(b_res.status, 201);
    assert.equal(b_res.headers?.['idempotent-replayed'], 'true');
    assert.equal(items_of(db).length, 1);
    assert.deepEqual(
        db.tables.docket_webhook_requests.map(r => r.claim),
        ['A']
    );
});

test('a failed save that added nothing frees the key for a retry', async () => {
    const db = setup();
    const insert = db.insert;
    let fail = true;
    db.insert = async (table, rows) => {
        if (table === 'docket_items' && fail) {
            throw new InvokeDBError('create docket_items: HTTP 400', { status: 400, saved: 0 });
        }
        return insert(table, rows);
    };
    const headers = { 'idempotency-key': 'retry-me' };
    const res = await handle_list_webhook(post({ input: 'a' }, { headers }), 'L1', deps(db));
    assert.equal(res.status, 503);
    assert.equal(db.tables.docket_webhook_requests.length, 0);
    fail = false;
    const again = await handle_list_webhook(post({ input: 'a' }, { headers }), 'L1', deps(db));
    assert.equal(again.status, 201);
    assert.equal(items_of(db).length, 1);
});

test('a save the database may have made keeps its answer under the key', async () => {
    const db = setup();
    const insert = db.insert;
    db.insert = async (table, rows) => {
        if (table === 'docket_items') {
            throw new InvokeDBError('create docket_items: HTTP 502', { status: 502, saved: 0, unsure: true });
        }
        return insert(table, rows);
    };
    const headers = { 'idempotency-key': 'unsure' };
    const res = await handle_list_webhook(post({ input: 'a' }, { headers }), 'L1', deps(db));
    assert.equal(res.status, 500);
    assert.equal(res.body.unsure, true);
    db.insert = insert;
    const again = await handle_list_webhook(post({ input: 'a' }, { headers }), 'L1', deps(db));
    assert.equal(again.status, 500);
    assert.equal(again.headers?.['idempotent-replayed'], 'true');
    assert.equal(items_of(db).length, 0);
});

test('a bad Idempotency-Key is 400', async () => {
    const db = setup();
    const res = await handle_list_webhook(
        post({ input: 'a' }, { headers: { 'idempotency-key': 'has space' } }),
        'L1',
        deps(db)
    );
    assert.equal(res.status, 400);
    assert.equal(items_of(db).length, 0);
});
