import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import {
    assert_not_demo,
    DemoReadOnlyError,
    sign_session,
    verify_session,
    type SessionUser
} from '../lib/auth.ts';
import { month_spend } from '../lib/agent-client.ts';
import { encrypt } from '../lib/crypto.ts';
import { get_demo_user, get_list, get_lists } from '../lib/data.ts';
import { demo_data_errors, seed_demo, type DemoData } from '../lib/demo-seed.ts';
import { start_discovery, add_suggestions } from '../lib/discovery.ts';
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';
import { sign_delivery } from '../lib/invokedb-source.ts';
import { handle_invokedb_webhook } from '../lib/invokedb-watch.ts';
import { edit_list } from '../lib/list-edit.ts';
import { handle_list_webhook } from '../lib/list-webhook.ts';
import { handle_session_event, start_next_batch, start_research, type ResearchClient } from '../lib/research.ts';
import { retry_failed_items, retry_item } from '../lib/retry.ts';
import { switch_runner } from '../lib/runner-switch.ts';
import { new_webhook_token } from '../lib/webhook.ts';
import { write_back } from '../lib/write-back.ts';

// See the demo: a read-only session for the shared demo user, and demo lists nothing researches,
// searches, writes back or adds to. No live calls: the database is in memory, Anthropic is a fake
// that fails the test if it's called, and `fetch` is stubbed to record anything that reaches it.

const SECRET = 'test-session-secret-'.padEnd(40, 'x');
const DEMO_USER = '64a0000000000000000000d0';
const DEMO_LIST = '64b0000000000000000000d1';
const DEMO_ITEM_NEW = '64c0000000000000000000d1';
const DEMO_ITEM_FAILED = '64c0000000000000000000d2';
const DEMO_ITEM_RESEARCHING = '64c0000000000000000000d3';
const TOKEN = new_webhook_token();
const KEY = randomBytes(32);
const WEBHOOK_SECRET = 'whsec_' + randomBytes(8).toString('hex');

/** An in-memory InvokeDB that records every write. */
function fake_db(tables: Record<string, Row[]>) {
    let next = 1;
    const writes: string[] = [];
    const fake = {
        tables,
        writes,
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
            writes.push(`insert ${table}`);
            tables[table] ??= [];
            for (const row of rows) {
                const _id = (next++).toString(16).padStart(24, '0');
                tables[table].push({ _id, ...row });
            }
        },
        async update(table: string, rows: Row[]) {
            writes.push(`update ${table}`);
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        },
        async delete(table: string, ids: string[]) {
            writes.push(`delete ${table}`);
            tables[table] = (tables[table] ?? []).filter(r => !ids.includes(r._id));
        }
    };
    return fake as typeof fake & InvokeDB;
}

/** The demo user, one demo list with every status, and a real user's list. */
function demo_db() {
    return fake_db({
        docket_users: [
            { _id: DEMO_USER, github_id: 0, login: 'demo', demo: 1, created_at: '2026-01-01T00:00:00Z' },
            { _id: '64a000000000000000000001', github_id: 42, login: 'alice', created_at: '2026-01-02T00:00:00Z' }
        ],
        docket_lists: [
            {
                _id: DEMO_LIST,
                user_id: DEMO_USER,
                name: 'Sample',
                brief: 'What they do',
                fields: '[{"name":"hq","type":"text","description":""}]',
                demo: 1,
                // As if someone set these on a demo list: still never used
                webhook_token: TOKEN,
                invokedb_table: 'leads',
                invokedb_input_columns: '["company"]',
                invokedb_answer_columns: '{"hq":"hq"}',
                invokedb_key: encrypt('ik_user_key', KEY),
                invokedb_secret: encrypt(WEBHOOK_SECRET, KEY),
                created_at: '2026-01-03T00:00:00Z'
            }
        ],
        docket_items: [
            { _id: DEMO_ITEM_NEW, list_id: DEMO_LIST, input: 'Acme', status: 'new', created_at: '2026-01-04' },
            { _id: DEMO_ITEM_FAILED, list_id: DEMO_LIST, input: 'Globex', status: 'failed', error: 'x', created_at: '2026-01-05' },
            {
                _id: DEMO_ITEM_RESEARCHING,
                list_id: DEMO_LIST,
                input: 'Initech',
                status: 'researching',
                session_id: 'sesn_demo',
                source_row_id: 'r1',
                created_at: '2026-01-06'
            }
        ],
        docket_findings: [],
        docket_discoveries: [
            {
                _id: '64d0000000000000000000d1',
                list_id: DEMO_LIST,
                request: 'more',
                count: 2,
                key: 'k',
                status: 'done',
                suggestions: '[{"name":"Hooli","reason":"r","source_url":"https://x.example"}]',
                created_at: '2026-01-07'
            }
        ],
        docket_discovery_claims: [],
        docket_webhook_requests: []
    });
}

/** An Anthropic client that fails the test if anything is called. */
function no_anthropic(): ResearchClient & { calls: string[] } {
    const calls: string[] = [];
    const fail = (what: string) => {
        calls.push(what);
        throw new Error(`Anthropic was called: ${what}`);
    };
    return {
        calls,
        beta: {
            sessions: {
                create: () => fail('sessions.create'),
                retrieve: () => fail('sessions.retrieve'),
                events: { list: () => fail('sessions.events.list') }
            },
            webhooks: { unwrap: () => fail('webhooks.unwrap') }
        }
    };
}

const ENV = {
    DOCKET_AGENT_ID: 'agent_x',
    DOCKET_FINDER_AGENT_ID: 'agent_f',
    DOCKET_ENVIRONMENT_ID: 'env_x',
    DOCKET_MONTHLY_CAP_USD: '50'
};

// ---- The session token and the guard ----

test('a demo session token keeps its demo flag; an ordinary one has none', () => {
    const demo = verify_session(sign_session({ id: DEMO_USER, login: 'demo', demo: true }, SECRET), SECRET);
    assert.deepEqual(demo, { id: DEMO_USER, login: 'demo', demo: true });
    const alice = verify_session(sign_session({ id: 'a', login: 'alice' }, SECRET), SECRET);
    assert.deepEqual(alice, { id: 'a', login: 'alice' });
});

test('the demo flag cannot be added to a token without the secret', () => {
    const token = sign_session({ id: 'a', login: 'alice' }, SECRET);
    const [data, signature] = token.split('.');
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    const forged = Buffer.from(JSON.stringify({ ...payload, demo: true })).toString('base64url');
    assert.equal(verify_session(`${forged}.${signature}`, SECRET), null);
});

test('assert_not_demo refuses a demo user and lets anyone else through', () => {
    assert.throws(() => assert_not_demo({ id: 'd', login: 'demo', demo: true }), DemoReadOnlyError);
    const alice: SessionUser = { id: 'a', login: 'alice' };
    assert.equal(assert_not_demo(alice), alice);
});

// ---- Every server action, called as the demo ----

test('every server action but signing out refuses a demo session before anything else runs', async () => {
    let token: string | undefined = sign_session({ id: DEMO_USER, login: 'demo', demo: true }, SECRET);
    const jar = {
        get: (name: string) => (name === 'docket_session' && token ? { name, value: token } : undefined),
        set: () => {},
        delete: () => {}
    };
    mock.module('next/headers', {
        namedExports: { cookies: async () => jar, headers: async () => new Headers() }
    });
    mock.module('next/navigation', {
        namedExports: {
            redirect: (to: string) => {
                throw new Error(`redirect ${to}`);
            }
        }
    });
    mock.module('next/cache', { namedExports: { refresh: () => {} } });
    const fetches: string[] = [];
    const real_fetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
        fetches.push(String(url));
        throw new Error('no network in tests');
    }) as typeof fetch;
    const env = { ...process.env };
    Object.assign(process.env, {
        DOCKET_SESSION_SECRET: SECRET,
        DOCKET_ALLOWED_LOGINS: 'alice',
        INVOKEDB_API_KEY: 'test-key',
        ANTHROPIC_API_KEY: 'test-key',
        ...ENV
    });
    try {
        const actions = await import('../app/actions.ts');
        const form = new FormData();
        for (const [k, v] of Object.entries({
            name: 'New', brief: 'b', fields: '', items: 'Acme', request: 'find things', count: '3',
            table: 'leads', input_columns: 'company', answer_columns: '', key: 'k', secret: 's', pick: '0'
        })) {
            form.set(k, v);
        }
        const id = DEMO_LIST;
        const prev = { errors: [] };
        // Each action, with arguments its form would send. A new action must be added here: the
        // check below fails for an action that has no call
        const calls: Record<string, () => Promise<unknown>> = {
            create_list_action: () => actions.create_list_action(prev, form),
            find_items_action: () => actions.find_items_action(id, prev, form),
            add_suggestions_action: () => actions.add_suggestions_action(id, '64d0000000000000000000d1', prev, form),
            dismiss_suggestions_action: () => actions.dismiss_suggestions_action(id, '64d0000000000000000000d1'),
            update_list_action: () => actions.update_list_action(id, prev, form),
            add_items_action: () => actions.add_items_action(id, prev, form),
            research_action: () => actions.research_action(id),
            retry_item_action: () => actions.retry_item_action(DEMO_ITEM_FAILED),
            retry_failed_action: () => actions.retry_failed_action(id),
            rotate_webhook_token_action: () => actions.rotate_webhook_token_action(id),
            switch_runner_action: () => actions.switch_runner_action(id, prev, form),
            save_invokedb_source_action: () => actions.save_invokedb_source_action(id, prev, form),
            disconnect_invokedb_action: () => actions.disconnect_invokedb_action(id),
            create_runner_token_action: () => actions.create_runner_token_action(prev, form),
            revoke_runner_token_action: () => actions.revoke_runner_token_action('64e0000000000000000000d1')
        };
        const exported = Object.keys(actions).filter(name => name !== 'sign_out_action');
        assert.deepEqual(exported.sort(), Object.keys(calls).sort(), 'every action is called as the demo');
        for (const [name, call] of Object.entries(calls)) {
            await assert.rejects(call, DemoReadOnlyError, `${name} refuses the demo`);
        }
        assert.deepEqual(fetches, [], 'no InvokeDB, Anthropic or runner call');

        // The same guard lets a signed-in, allowed user through (so the refusals above are the demo's)
        token = sign_session({ id: '64a000000000000000000001', login: 'alice' }, SECRET);
        assert.deepEqual(await actions.research_action('not-an-id'), {
            errors: ['That list no longer exists.']
        });
        // Signed out: sent to sign in, as before
        token = undefined;
        await assert.rejects(() => actions.research_action(id), /redirect \/signin/);
    } finally {
        globalThis.fetch = real_fetch;
        process.env = env;
    }
});

// ---- Demo lists: never researched, searched, written back or reached by a webhook ----

test('the demo user is found by its flag, and its lists read as demo lists', async () => {
    const db = demo_db();
    assert.deepEqual(await get_demo_user(db), { id: DEMO_USER, login: 'demo' });
    const list = await get_list(DEMO_LIST, DEMO_USER, db);
    assert.equal(list?.demo, true);
    assert.equal(await get_demo_user(fake_db({ docket_users: [] })), null);
});

test('viewing the demo lists writes nothing, even when their counts are stale', async () => {
    const db = demo_db();
    const [list] = await get_lists(DEMO_USER, db);
    assert.equal(list.total, 3);
    assert.equal(list.counts.failed, 1);
    assert.deepEqual(db.writes, []);
});

test('research never starts on a demo list, and calls neither Anthropic nor the database', async () => {
    const db = demo_db();
    const client = no_anthropic();
    const list = (await get_list(DEMO_LIST, DEMO_USER, db))!;
    db.writes.length = 0;
    assert.deepEqual(await start_next_batch(list, { client, db, env: ENV }), {
        started: 0,
        waiting: 0,
        capped: false
    });
    // Even started item by item, a demo list's item isn't claimed
    assert.equal(await start_research({ id: DEMO_ITEM_NEW, input: 'Acme' }, list, { client, db, env: ENV }), false);
    assert.deepEqual(client.calls, []);
    assert.deepEqual(db.writes, []);
    assert.equal(db.tables.docket_items.find(i => i._id === DEMO_ITEM_NEW)?.status, 'new');
});

test('a webhook event for a demo item saves nothing', async () => {
    const db = demo_db();
    const client = {
        ...no_anthropic(),
        beta: {
            ...no_anthropic().beta,
            sessions: {
                ...no_anthropic().beta.sessions,
                retrieve: async (id: string) => ({ id, status: 'idle', metadata: { item_id: DEMO_ITEM_RESEARCHING } })
            }
        }
    } as unknown as ResearchClient;
    const event = { data: { type: 'session.status_idled', id: 'sesn_demo' } };
    assert.equal(await handle_session_event(event, { client, db, env: ENV }), 'ignored');
    assert.deepEqual(db.writes, []);
});

test('no search starts on a demo list, and its suggestions are never added', async () => {
    const db = demo_db();
    const client = no_anthropic();
    const list = (await get_list(DEMO_LIST, DEMO_USER, db))!;
    db.writes.length = 0;
    const started = await start_discovery(list, { request: 'more', count: 3 }, { client, db, env: ENV });
    assert.equal(started.ok, false);
    const added = await add_suggestions(list, '64d0000000000000000000d1', [0], db);
    assert.equal(added.ok, false);
    assert.deepEqual(client.calls, []);
    assert.deepEqual(db.writes, []);
});

test('a demo list is not edited, switched, or its failed items retried', async () => {
    const db = demo_db();
    const client = no_anthropic();
    assert.equal((await edit_list(DEMO_LIST, DEMO_USER, { name: 'X', brief: 'y', fields: '' }, db)).ok, false);
    assert.equal((await retry_item(DEMO_ITEM_FAILED, DEMO_USER, { client, db, env: ENV })).ok, false);
    assert.equal((await retry_failed_items(DEMO_LIST, DEMO_USER, { client, db, env: ENV })).ok, false);
    const demo = { id: DEMO_USER, login: 'demo' };
    assert.equal((await switch_runner(DEMO_LIST, demo, 'local', undefined, db)).ok, false);
    assert.equal((await switch_runner(DEMO_LIST, demo, 'managed', 'demo', db)).ok, false);
    assert.deepEqual(client.calls, []);
    assert.deepEqual(db.writes, []);
});

test("a demo list's webhook URL refuses items, even with its token", async () => {
    const db = demo_db();
    const request = new Request(`https://docket.test/api/lists/${DEMO_LIST}/items`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ input: 'Acme' })
    });
    const res = await handle_list_webhook(request, DEMO_LIST, { db });
    assert.equal(res.status, 401);
    assert.deepEqual(db.writes, []);
});

test("a demo list ignores InvokeDB's row webhook, even signed with its secret", async () => {
    const db = demo_db();
    const now = Date.now();
    const body = JSON.stringify({
        id: 'del_1',
        event: 'row.created',
        created_at: new Date(now).toISOString(),
        webhook_id: 'wh_1',
        table: { id: 7, name: 'leads' },
        rows: [{ _id: 'r9', company: 'Hooli' }]
    });
    const headers = new Headers({ 'invokedb-signature': sign_delivery(body, WEBHOOK_SECRET, Math.floor(now / 1000)) });
    let started = 0;
    const res = await handle_invokedb_webhook(body, headers, DEMO_LIST, {
        db,
        now: () => now,
        encryption_key: KEY,
        start: async () => ({ started: ++started })
    });
    assert.equal(res.status, 401);
    assert.equal(started, 0);
    assert.deepEqual(db.writes, []);
});

test("a demo item's answers are never written back to InvokeDB", async () => {
    const db = demo_db();
    const list = (await get_list(DEMO_LIST, DEMO_USER, db))!;
    const made: string[] = [];
    const result = await write_back(
        { id: DEMO_ITEM_RESEARCHING, list_id: DEMO_LIST, source_row_id: 'r1', writeback_error: '' },
        list,
        { hq: 'Lisbon' },
        {
            db,
            encryption_key: KEY,
            source_client: key => {
                made.push(key);
                throw new Error('the user InvokeDB was called');
            }
        }
    );
    assert.equal(result, 'nothing');
    assert.deepEqual(made, []);
    assert.deepEqual(db.writes, []);
});

// ---- The seed ----

const DATA: DemoData = JSON.parse(readFileSync(new URL('../scripts/demo-data.json', import.meta.url), 'utf8'));

test('the demo data in scripts/demo-data.json is valid and shows every status', () => {
    assert.deepEqual(demo_data_errors(DATA), []);
    assert.ok(DATA.lists.length >= 2);
    const statuses = new Set(DATA.lists.flatMap(l => l.items.map(i => i.status)));
    assert.deepEqual([...statuses].sort(), ['done', 'failed', 'new', 'researching']);
    for (const list of DATA.lists) assert.ok(list.items.length >= 10, `${list.name} has a dozen or so items`);
});

test('the demo data checks catch mistakes', () => {
    const bad: DemoData = {
        login: 'demo',
        lists: [
            {
                name: 'L',
                brief: 'b',
                fields: [{ name: 'hq', type: 'text', description: '' }],
                items: [
                    { input: 'A', status: 'done', answers: { nope: 1 } },
                    { input: 'B', status: 'failed' },
                    {
                        input: 'C',
                        status: 'done',
                        summary: 's',
                        findings: [{ claim: 'c', source_url: 'javascript:alert(1)', source_title: '', quote: '', confidence: 'high' }]
                    }
                ]
            }
        ]
    };
    const errors = demo_data_errors(bad);
    assert.ok(errors.some(e => e.includes('"A" is done with no summary')));
    assert.ok(errors.some(e => e.includes('answers "nope"')));
    assert.ok(errors.some(e => e.includes('"B" failed with no error')));
    assert.ok(errors.some(e => e.includes("isn't an https URL")));
});

/** The demo's rows, without ids or times, to compare two seeds. */
function snapshot(db: ReturnType<typeof fake_db>, user_id: string) {
    const lists = db.tables.docket_lists.filter(l => l.user_id === user_id);
    return lists
        .map(l => ({
            name: l.name,
            demo: l.demo,
            webhook_token: l.webhook_token,
            items: db.tables.docket_items
                .filter(i => i.list_id === l._id)
                .map(i => ({
                    input: i.input,
                    status: i.status,
                    findings: db.tables.docket_findings.filter(f => f.item_id === i._id).map(f => f.claim)
                }))
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

test('seeding makes the demo user and its lists, and seeding again resets them', async () => {
    const db = fake_db({
        docket_users: [{ _id: '64a000000000000000000001', github_id: 42, login: 'alice', created_at: '2026-01-01' }],
        docket_lists: [{ _id: '64b000000000000000000001', user_id: '64a000000000000000000001', name: 'Mine', brief: 'b' }],
        docket_items: [{ _id: '64c000000000000000000001', list_id: '64b000000000000000000001', input: 'Keep', status: 'new' }],
        docket_findings: [],
        docket_discoveries: [],
        docket_discovery_claims: [],
        docket_webhook_requests: []
    });
    const now = Date.parse('2026-12-01T12:00:00Z');
    const user_id = await seed_demo(db, DATA, now);
    const users = db.tables.docket_users.filter(u => u.demo === 1);
    assert.equal(users.length, 1);
    assert.equal(users[0]._id, user_id);
    assert.equal(users[0].login, 'demo');
    assert.equal(users[0].github_id, 0);
    const first = snapshot(db, user_id);
    assert.equal(first.length, DATA.lists.length);
    for (const list of first) {
        assert.equal(list.demo, 1);
        assert.equal(list.webhook_token, '');
    }
    const findings = DATA.lists.flatMap(l => l.items.flatMap(i => i.findings ?? [])).length;
    assert.equal(db.tables.docket_findings.length, findings);

    // Someone's leftovers on a demo list are wiped by the next seed
    const demo_list = db.tables.docket_lists.find(l => l.user_id === user_id)!;
    db.tables.docket_items.push({ _id: 'ffffffffffffffffffffffff', list_id: demo_list._id, input: 'Extra', status: 'new' });
    demo_list.name = 'Renamed';
    await seed_demo(db, DATA, now + 60_000);
    assert.equal(db.tables.docket_users.filter(u => u.demo === 1).length, 1);
    assert.deepEqual(snapshot(db, user_id), first);
    assert.equal(db.tables.docket_findings.length, findings);

    // Nobody else's rows are touched
    assert.deepEqual(
        db.tables.docket_lists.filter(l => l.user_id !== user_id).map(l => l.name),
        ['Mine']
    );
    assert.deepEqual(
        db.tables.docket_items.filter(i => i.input === 'Keep').map(i => i.list_id),
        ['64b000000000000000000001']
    );

    // The home page shows the seeded counts without writing
    db.writes.length = 0;
    const lists = await get_lists(user_id, db);
    assert.equal(lists.length, DATA.lists.length);
    assert.ok(lists.every(l => l.demo));
    assert.equal(lists[0].name, DATA.lists[0].name, 'the first list in the data shows first');
    assert.deepEqual(db.writes, []);
});

test("the demo's sample costs and researching items don't count toward the monthly cap", async () => {
    const MINE = '64b000000000000000000001';
    const db = fake_db({
        docket_users: [{ _id: '64a000000000000000000001', github_id: 42, login: 'alice', created_at: '2026-01-01' }],
        docket_lists: [{ _id: MINE, user_id: '64a000000000000000000001', name: 'Mine', brief: 'b' }],
        docket_items: [
            {
                _id: '64c000000000000000000001',
                list_id: MINE,
                input: 'Real',
                status: 'done',
                cost_usd: 0.4,
                updated_at: new Date().toISOString()
            },
            { _id: '64c000000000000000000002', list_id: MINE, input: 'Busy', status: 'researching' }
        ],
        docket_findings: [],
        docket_discoveries: [],
        docket_discovery_claims: [],
        docket_webhook_requests: []
    });
    const env = { DOCKET_ITEM_BUDGET_USD: '1', DOCKET_MONTHLY_CAP_USD: '50' };
    const before = await month_spend({ db, env });
    assert.equal(before.spent, 0.4 + 1);
    await seed_demo(db, DATA, Date.now());
    // The seed did add costs this month and researching items, on the demo lists
    assert.ok(db.tables.docket_items.some(i => i.status === 'researching' && i.list_id !== MINE));
    assert.ok(db.tables.docket_items.some(i => typeof i.cost_usd === 'number' && i.list_id !== MINE));
    assert.deepEqual(await month_spend({ db, env }), before);
});

test('seeding refuses data that is not valid, before writing anything', async () => {
    const db = fake_db({ docket_users: [] });
    await assert.rejects(seed_demo(db, { login: 'demo', lists: [] }), /not valid/);
    assert.deepEqual(db.writes, []);
});
