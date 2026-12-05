import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import {
    add_items,
    add_source_items,
    create_list,
    delete_runner_token,
    requeue_stale_claims
} from '../lib/data.ts';
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';
import { RESEARCH_SYSTEM_PROMPT } from '../lib/research-agent.ts';
import { handle_claim, handle_result } from '../lib/runner-api.ts';
import { hash_runner_token, new_runner_token, RATE_LIMIT, STALE_CLAIM_MS } from '../lib/runner.ts';

// The runner API with the database in memory: no live calls. Nothing here has an Anthropic client
// at all, so a test that reached Managed Agents would fail.

function fake_db(tables: Record<string, Row[]> = {}) {
    let next = 1;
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
        async insert(table: string, rows: Record<string, unknown>[]) {
            fake.writes++;
            tables[table] ??= [];
            for (const row of rows) tables[table].push({ _id: `new${next++}`, ...row });
        },
        async update(table: string, rows: Row[]) {
            fake.writes++;
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        },
        async delete(table: string, ids: string[]) {
            fake.writes++;
            tables[table] = (tables[table] ?? []).filter(r => !ids.includes(r._id));
        }
    };
    return fake as typeof fake & InvokeDB;
}

// Row ids are 24 hex characters
const id = (n: number) => n.toString(16).padStart(24, '0');
const ALICE_LOCAL = id(1);
const ALICE_MANAGED = id(2);
const BOB_LOCAL = id(3);
const A1 = id(11);
const A2 = id(12);
const AM = id(13);
const B1 = id(21);
const T1 = id(31);
const T2 = id(32);

const ALICE_TOKEN = new_runner_token();
const BOB_TOKEN = new_runner_token();
const NOW = Date.parse('2026-12-03T12:00:00Z');

function setup() {
    return fake_db({
        docket_users: [
            { _id: 'alice', login: 'alice' },
            { _id: 'bob', login: 'bob' }
        ],
        docket_lists: [
            { _id: ALICE_LOCAL, user_id: 'alice', name: 'Mine', brief: 'What they do', fields: '[{"name":"size","type":"number"}]', runner: 'local', created_at: '1' },
            { _id: ALICE_MANAGED, user_id: 'alice', name: 'Managed', brief: 'b', fields: '[]', runner: 'managed', created_at: '2' },
            { _id: BOB_LOCAL, user_id: 'bob', name: "Bob's", brief: 'Secret brief', fields: '[]', runner: 'local', created_at: '0' }
        ],
        docket_items: [
            { _id: A1, list_id: ALICE_LOCAL, input: 'Acme', status: 'queued', created_at: '1' },
            { _id: A2, list_id: ALICE_LOCAL, input: 'Globex', status: 'queued', created_at: '2' },
            { _id: AM, list_id: ALICE_MANAGED, input: 'Managed one', status: 'new', created_at: '1' },
            { _id: B1, list_id: BOB_LOCAL, input: "Bob's item", status: 'queued', created_at: '0' }
        ],
        docket_findings: [],
        docket_runner_tokens: [
            { _id: T1, user_id: 'alice', name: 'Mac mini', token_hash: hash_runner_token(ALICE_TOKEN) },
            { _id: T2, user_id: 'bob', name: 'Laptop', token_hash: hash_runner_token(BOB_TOKEN) }
        ]
    });
}

function post(path: string, body: unknown, token: string | null = ALICE_TOKEN) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    return new Request(`https://docket.test${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

const ENV: Record<string, string | undefined> = { DOCKET_ALLOWED_LOGINS: 'alice, Bob' };

const claim = (db: InvokeDB, n = 3, token: string | null = ALICE_TOKEN, now = NOW, env = ENV) =>
    handle_claim(post('/api/runner/claim', { n }, token), { db, now: () => now, env });
const result = (db: InvokeDB, body: unknown, token: string | null = ALICE_TOKEN, now = NOW, env = ENV) =>
    handle_result(post('/api/runner/result', body, token), { db, now: () => now, env });

const item = (db: ReturnType<typeof fake_db>, item_id: string) =>
    db.tables.docket_items.find(r => r._id === item_id)!;

const RESULT_TEXT =
    'Here is what I found.\n' +
    JSON.stringify({
        summary: 'Acme makes anvils.',
        answers: { size: 120 },
        findings: [
            {
                claim: 'Acme makes anvils',
                source_url: 'https://acme.example/about',
                source_title: 'About Acme',
                quote: 'We make anvils.',
                confidence: 'high'
            }
        ]
    });

test("claim returns only the token owner's local items, never another user's or a managed list's", async () => {
    const db = setup();
    const res = await claim(db);
    assert.equal(res.status, 200);
    const items = res.body.items as Record<string, unknown>[];
    assert.deepEqual(items.map(i => i.item_id), [A1, A2]);
    assert.equal(items[0].input, 'Acme');
    assert.equal(items[0].brief, 'What they do');
    assert.deepEqual(items[0].fields, [{ name: 'size', type: 'number', description: '' }]);
    // The managed agent's own prompt and system prompt, with the item text delimited as data
    assert.match(String(items[0].prompt), /<item_text>\nAcme\n<\/item_text>/);
    assert.equal(res.body.system_prompt, RESEARCH_SYSTEM_PROMPT);
    assert.equal(item(db, A1).status, 'researching');
    assert.equal(item(db, A1).claimed_at, new Date(NOW).toISOString());
    // Bob's item and Alice's managed one are untouched
    assert.equal(item(db, B1).status, 'queued');
    assert.equal(item(db, AM).status, 'new');
    // Nothing more to claim for Alice; Bob's runner gets only Bob's item
    assert.deepEqual((await claim(db)).body.items, []);
    const bob = await claim(db, 3, BOB_TOKEN);
    assert.deepEqual((bob.body.items as Record<string, unknown>[]).map(i => i.item_id), [B1]);
});

test('claim takes at most n items, and at most 3', async () => {
    const db = setup();
    for (let i = 0; i < 5; i++) {
        db.tables.docket_items.push({ _id: id(100 + i), list_id: ALICE_LOCAL, input: `x${i}`, status: 'queued', created_at: `3${i}` });
    }
    assert.equal(((await claim(db, 1)).body.items as unknown[]).length, 1);
    assert.equal(((await claim(db, 50)).body.items as unknown[]).length, 3);
});

test('a missing, malformed, unknown or revoked token is refused and touches nothing', async () => {
    const db = setup();
    for (const token of [null, 'nope', new_runner_token()]) {
        const res = await claim(db, 3, token);
        assert.equal(res.status, 401, String(token));
        assert.equal((await result(db, { item_id: A1, text: RESULT_TEXT }, token)).status, 401);
    }
    assert.equal(db.writes, 0);
    // Revoked: the row is gone (and only its owner can revoke it)
    assert.equal(await delete_runner_token(T1, 'bob', db), false);
    assert.equal(await delete_runner_token(T1, 'alice', db), true);
    const res = await claim(db, 3, ALICE_TOKEN);
    assert.equal(res.status, 401);
    assert.equal(item(db, A1).status, 'queued');
});

test('a token whose user was taken off DOCKET_ALLOWED_LOGINS is refused and touches nothing', async () => {
    const db = setup();
    // Alice's runner claims an item while she is allowed in
    assert.equal((await claim(db, 1)).status, 200);
    assert.equal(item(db, A1).status, 'researching');
    const writes = db.writes;
    // Then her login is taken off the list: her token claims nothing and saves nothing
    const without_alice = { DOCKET_ALLOWED_LOGINS: 'bob' };
    assert.equal((await claim(db, 3, ALICE_TOKEN, NOW, without_alice)).status, 401);
    const res = await result(db, { item_id: A1, text: RESULT_TEXT }, ALICE_TOKEN, NOW, without_alice);
    assert.equal(res.status, 401);
    assert.equal(db.writes, writes);
    assert.equal(item(db, A1).status, 'researching');
    assert.equal(item(db, A2).status, 'queued');
    assert.equal(db.tables.docket_findings.length, 0);
    // An empty allow-list lets nobody in; Bob, still on the list, is unaffected
    assert.equal((await claim(db, 3, BOB_TOKEN, NOW, {})).status, 401);
    assert.equal((await claim(db, 3, BOB_TOKEN, NOW, without_alice)).status, 200);
});

test("a result for someone else's item, or a managed list's, is refused", async () => {
    const db = setup();
    await claim(db, 3, BOB_TOKEN);
    const theirs = await result(db, { item_id: B1, text: RESULT_TEXT }, ALICE_TOKEN);
    assert.equal(theirs.status, 404);
    assert.equal(item(db, B1).status, 'researching');
    assert.equal(db.tables.docket_findings.length, 0);

    item(db, AM).status = 'researching';
    const managed = await result(db, { item_id: AM, text: RESULT_TEXT }, ALICE_TOKEN);
    assert.equal(managed.status, 404);
    assert.equal(item(db, AM).status, 'researching');
    // Unknown and malformed ids read the same
    assert.equal((await result(db, { item_id: id(4242), text: 'x' })).status, 404);
    assert.equal((await result(db, { item_id: 'nope', text: 'x' })).status, 404);
});

test('an item claimed before its list was switched to managed still takes its result', async () => {
    const db = setup();
    await claim(db, 1);
    assert.equal(item(db, A1).status, 'researching');
    db.tables.docket_lists.find(r => r._id === ALICE_LOCAL)!.runner = 'managed';
    // The list is no longer the runner's: nothing more is claimed from it
    assert.deepEqual((await claim(db, 3)).body, { items: [] });
    assert.deepEqual((await result(db, { item_id: A1, text: RESULT_TEXT })).body, { status: 'done' });
    assert.equal(item(db, A1).status, 'done');
    // Bob's runner still can't answer for it
    item(db, A2).status = 'researching';
    item(db, A2).session_id = 'runner:x';
    assert.equal((await result(db, { item_id: A2, text: RESULT_TEXT }, BOB_TOKEN)).status, 404);
});

test('a result is saved like a managed one, and a duplicate saves nothing twice', async () => {
    const db = setup();
    await claim(db, 1);
    const first = await result(db, { item_id: A1, text: RESULT_TEXT });
    assert.deepEqual(first, { status: 200, body: { status: 'done' } });
    const saved = item(db, A1);
    assert.equal(saved.status, 'done');
    assert.equal(saved.summary, 'Acme makes anvils.');
    assert.equal(saved.answers, JSON.stringify({ size: 120 }));
    assert.equal(saved.session_id, '');
    assert.equal(saved.cost_usd, undefined, 'a runner costs the app nothing');
    assert.equal(db.tables.docket_findings.length, 1);
    assert.equal(db.tables.docket_findings[0].item_id, A1);

    const writes = db.writes;
    const again = await result(db, { item_id: A1, text: RESULT_TEXT });
    assert.deepEqual(again, { status: 200, body: { status: 'duplicate' } });
    assert.equal(db.tables.docket_findings.length, 1);
    // Only the token's use was saved
    assert.equal(db.writes, writes + 1);
});

test("a result that doesn't parse, or a runner's error, marks the item failed", async () => {
    const db = setup();
    await claim(db, 2);
    assert.deepEqual((await result(db, { item_id: A1, text: 'no json here' })).body, { status: 'failed' });
    assert.equal(item(db, A1).status, 'failed');
    assert.match(String(item(db, A1).error), /could not be read/);
    assert.deepEqual((await result(db, { item_id: A2, error: 'Claude Code stopped (error_max_turns)' })).body, {
        status: 'failed'
    });
    assert.match(String(item(db, A2).error), /runner could not research this item: Claude Code stopped/);
    assert.equal(db.tables.docket_findings.length, 0);
});

test('a result for an item that is not claimed is refused', async () => {
    const db = setup();
    const res = await result(db, { item_id: A1, text: RESULT_TEXT });
    assert.equal(res.status, 409);
    assert.equal(item(db, A1).status, 'queued');
    assert.equal((await result(db, { item_id: A1 })).status, 400);
    assert.equal((await result(db, { item_id: A1, text: 'x', error: 'y' })).status, 400);
});

test('a claim with no result for 30 minutes goes back to queued and is claimed again', async () => {
    const db = setup();
    await claim(db, 1);
    assert.equal(item(db, A1).status, 'researching');
    // Not yet stale: the next claim takes the next item
    const later = await claim(db, 1, ALICE_TOKEN, NOW + STALE_CLAIM_MS - 1000);
    assert.deepEqual((later.body.items as Record<string, unknown>[]).map(i => i.item_id), [A2]);
    // A2 was claimed later, so after A1's claim runs out only A1 is queued again and re-claimed
    const stale = await claim(db, 1, ALICE_TOKEN, NOW + STALE_CLAIM_MS + 1000);
    assert.deepEqual((stale.body.items as Record<string, unknown>[]).map(i => i.item_id), [A1]);
    assert.equal(item(db, A1).claimed_at, new Date(NOW + STALE_CLAIM_MS + 1000).toISOString());
    assert.equal(item(db, A2).status, 'researching');
    // The old claim's late result is still accepted (the item is the same user's and researching)
    assert.equal((await result(db, { item_id: A1, text: RESULT_TEXT })).status, 200);
});

test('a late result for a stale claim put back on a list switched to managed is refused', async () => {
    const db = setup();
    await claim(db, 1);
    assert.equal(item(db, A1).status, 'researching');
    db.tables.docket_lists.find(r => r._id === ALICE_LOCAL)!.runner = 'managed';
    // Research on the list puts the stale claim back to `new` (lib/research.ts start_next_batch)
    const moved = await requeue_stale_claims({ id: ALICE_LOCAL }, 'new', NOW + STALE_CLAIM_MS + 1000, db);
    assert.equal(moved, 1);
    assert.equal(item(db, A1).status, 'new');
    assert.equal(item(db, A1).session_id, '');
    assert.equal(item(db, A1).claimed_at, '');
    const late = await result(db, { item_id: A1, text: RESULT_TEXT });
    assert.equal(late.status, 409);
    assert.equal(item(db, A1).status, 'new');
    assert.equal(db.tables.docket_findings.length, 0);
    // Still refused as missing for another user's runner
    assert.equal((await result(db, { item_id: A1, text: RESULT_TEXT }, BOB_TOKEN)).status, 404);
});

test("a managed session's researching item is never put back by a runner's claim", async () => {
    const db = setup();
    Object.assign(item(db, A1), { status: 'researching', session_id: 'sesn_1', claimed_at: '' });
    await claim(db, 3, ALICE_TOKEN, NOW + 10 * STALE_CLAIM_MS);
    assert.equal(item(db, A1).status, 'researching');
    assert.equal(item(db, A1).session_id, 'sesn_1');
});

test('each token is rate-limited', async () => {
    const db = setup();
    for (let i = 0; i < RATE_LIMIT; i++) assert.equal((await claim(db, 1)).status, 200);
    const limited = await claim(db, 1);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers?.['retry-after']) > 0);
    assert.equal((await result(db, { item_id: A1, text: RESULT_TEXT })).status, 429);
    // Another token isn't limited by this one
    assert.equal((await claim(db, 1, BOB_TOKEN)).status, 200);
    // A minute later it's allowed again
    assert.equal((await claim(db, 1, ALICE_TOKEN, NOW + 61_000)).status, 200);
});

test("a local list's new items are queued, and a managed list's are new", async () => {
    const db = setup();
    await create_list({ name: 'L', brief: 'b', fields: [], runner: 'local' }, 'alice', db);
    const made = db.tables.docket_lists.at(-1)!;
    assert.equal(made.runner, 'local');
    await add_items({ id: made._id, runner: 'local' }, ['One'], db);
    assert.equal(db.tables.docket_items.at(-1)!.status, 'queued');
    await add_items({ id: ALICE_MANAGED, runner: 'managed' }, ['Two'], db);
    assert.equal(db.tables.docket_items.at(-1)!.status, 'new');
    await add_source_items({ id: made._id, runner: 'local' }, [{ row_id: 'r1', input: 'Row' }], db);
    assert.equal(db.tables.docket_items.at(-1)!.status, 'queued');
    // A list made without a choice is managed (as every list was before runners)
    await create_list({ name: 'M', brief: 'b', fields: [] }, 'alice', db);
    assert.equal(db.tables.docket_lists.at(-1)!.runner, 'managed');
});
