import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here: the test script runs Node with the
// react-server condition, as Next does for server code.
import { InvokeDB, InvokeDBError, retry_after_ms } from '../lib/invokedb.ts';

const KEY = 'idb_test_secret_key_123';

type Call = { url: string; init: RequestInit };

/** A fake fetch answering with the given responses in order, recording every call. */
function fake_fetch(responses: (() => Response)[]) {
    const calls: Call[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        const next = responses.shift();
        if (!next) throw new Error('unexpected fetch');
        return next();
    }) as typeof globalThis.fetch;
    return { fetch, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () =>
    new Response(JSON.stringify(body), { status, headers });

function client(fetch: typeof globalThis.fetch, sleeps: number[] = []) {
    return new InvokeDB({
        base: 'https://db.example/',
        key: KEY,
        fetch,
        sleep: async ms => {
            sleeps.push(ms);
        }
    });
}

test('query_all reads every page by cursor', async () => {
    const { fetch, calls } = fake_fetch([
        json({ data: [{ _id: 'a' }, { _id: 'b' }], next_cursor: 'c2' }),
        json({ data: [{ _id: 'c' }], next_cursor: null })
    ]);
    const rows = await client(fetch).query_all('docket_items', {
        filters: [{ column: 'list_id', op: 'eq', value: 'L1' }]
    });
    assert.deepEqual(
        rows.map(r => r._id),
        ['a', 'b', 'c']
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://db.example/api/v1/query?table=docket_items');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal((calls[0].init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
    const first = JSON.parse(String(calls[0].init.body));
    assert.equal(first.limit, 100);
    assert.equal(first.cursor, null);
    assert.deepEqual(first.filters, [{ column: 'list_id', op: 'eq', value: 'L1' }]);
    assert.equal(JSON.parse(String(calls[1].init.body)).cursor, 'c2');
});

test('a 429 is retried after retry-after', async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = fake_fetch([
        json({ error: 'slow down' }, 429, { 'retry-after': '2' }),
        json({ data: [{ _id: 'a' }] })
    ]);
    const rows = await client(fetch, sleeps).query_all('docket_lists');
    assert.equal(rows.length, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
});

test('5xx is retried 3 times, then fails', async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = fake_fetch(Array.from({ length: 4 }, () => json({}, 503)));
    await assert.rejects(client(fetch, sleeps).call('POST', 'query', 'docket_lists', {}), {
        name: 'InvokeDBError',
        status: 503
    });
    assert.equal(calls.length, 4);
    assert.deepEqual(sleeps, [1000, 2000, 3000]);
});

test('an error message never contains the key', async () => {
    const { fetch } = fake_fetch([json({ error: `bad key ${KEY}` }, 401)]);
    const error = await client(fetch)
        .call('POST', 'query', 'docket_lists', {})
        .then(
            () => assert.fail('should reject'),
            (e: unknown) => e
        );
    assert.ok(error instanceof InvokeDBError);
    assert.match(error.message, /HTTP 401/);
    assert.ok(!error.message.includes(KEY));
    assert.ok(!String(error.stack).includes(KEY));
});

test('a network failure becomes an InvokeDBError without the key', async () => {
    const fetch = (async () => {
        throw new Error(`connect ECONNREFUSED (Bearer ${KEY})`);
    }) as typeof globalThis.fetch;
    await assert.rejects(client(fetch).call('POST', 'query', 'docket_lists', {}), (e: Error) => {
        assert.ok(e instanceof InvokeDBError);
        assert.ok(!e.message.includes(KEY));
        return true;
    });
});

test('insert writes in batches of 100 without null values', async () => {
    const { fetch, calls } = fake_fetch([json({}), json({})]);
    const rows = Array.from({ length: 150 }, (_, i) => ({ input: `item ${i}`, summary: null }));
    await client(fetch).insert('docket_items', rows);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://db.example/api/v1/create?table=docket_items');
    const first = JSON.parse(String(calls[0].init.body));
    assert.equal(first.length, 100);
    assert.deepEqual(first[0], { input: 'item 0' });
    assert.equal(JSON.parse(String(calls[1].init.body)).length, 50);
});

test('update and delete use their actions', async () => {
    const { fetch, calls } = fake_fetch([json({}), json({})]);
    const db = client(fetch);
    await db.update('docket_items', [{ _id: 'a', status: 'done' }]);
    await db.delete('docket_items', ['a']);
    assert.equal(calls[0].init.method, 'PUT');
    assert.match(calls[0].url, /\/api\/v1\/update\?table=docket_items$/);
    assert.match(calls[1].url, /\/api\/v1\/delete\?table=docket_items$/);
    assert.deepEqual(JSON.parse(String(calls[1].init.body)), ['a']);
});

test('without a key the client says what to set', () => {
    const saved = process.env.INVOKEDB_API_KEY;
    delete process.env.INVOKEDB_API_KEY;
    try {
        assert.throws(() => new InvokeDB({ fetch: fake_fetch([]).fetch }), /INVOKEDB_API_KEY/);
    } finally {
        if (saved !== undefined) process.env.INVOKEDB_API_KEY = saved;
    }
});

test('a retry-after over 10s fails instead of waiting', async () => {
    const sleeps: number[] = [];
    const { fetch, calls } = fake_fetch([json({}, 429, { 'retry-after': '600' })]);
    await assert.rejects(client(fetch, sleeps).query_all('docket_lists'), {
        name: 'InvokeDBError',
        status: 429
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
});

test('a create that gets a 5xx is not sent again', async () => {
    const { fetch, calls } = fake_fetch([json({}, 504)]);
    await assert.rejects(client(fetch).insert('docket_items', [{ input: 'a' }]), {
        name: 'InvokeDBError',
        status: 504,
        saved: 0,
        unsure: true
    });
    assert.equal(calls.length, 1);
});

test('a failed insert says how many rows were saved', async () => {
    const { fetch, calls } = fake_fetch([json({}), json({ error: 'bad' }, 400)]);
    const rows = Array.from({ length: 150 }, (_, i) => ({ input: `item ${i}` }));
    await assert.rejects(client(fetch).insert('docket_items', rows), {
        name: 'InvokeDBError',
        status: 400,
        saved: 100,
        unsure: false
    });
    assert.equal(calls.length, 2);
});

test('an insert whose batch got no answer may have saved it', async () => {
    const no_answer = () => {
        throw new TypeError('fetch failed');
    };
    const { fetch } = fake_fetch([json({}), no_answer]);
    const rows = Array.from({ length: 150 }, (_, i) => ({ input: `item ${i}` }));
    await assert.rejects(client(fetch).insert('docket_items', rows), {
        name: 'InvokeDBError',
        status: undefined,
        saved: 100,
        unsure: true
    });
});

test('an insert still refused with 429 after the retries was not saved', async () => {
    const { fetch, calls } = fake_fetch([json({}, 429), json({}, 429), json({}, 429), json({}, 429)]);
    await assert.rejects(client(fetch).insert('docket_items', [{ input: 'a' }]), {
        name: 'InvokeDBError',
        status: 429,
        saved: 0,
        unsure: false
    });
    assert.equal(calls.length, 4);
});

test('retry_after_ms falls back to the attempt number', () => {
    assert.equal(retry_after_ms('5', 1), 5000);
    assert.equal(retry_after_ms(null, 2), 2000);
    assert.equal(retry_after_ms('soon', 3), 3000);
});
