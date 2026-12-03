import assert from 'node:assert/strict';
import { test } from 'node:test';
import type Anthropic from '@anthropic-ai/sdk';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';
import { handle_session_event, type ResearchClient } from '../lib/research.ts';
import { add_costs, month_spend_usd, type SessionEvent, type SessionInfo } from '../lib/research-session.ts';
import { retry_failed_items, retry_item } from '../lib/retry.ts';

// No live calls: the database is in memory and Anthropic's sessions are a fake.

const L1 = '64b000000000000000000001';
const L2 = '64b000000000000000000002';
const I1 = '64c000000000000000000001';
const I2 = '64c000000000000000000002';
const B1 = '64c0000000000000000000b1';

function fake_db(items: Row[]) {
    let next = 1;
    const tables: Record<string, Row[]> = {
        docket_lists: [
            { _id: L1, user_id: 'alice', name: 'Companies', brief: 'What they do', fields: '[]' },
            { _id: L2, user_id: 'bob', name: 'Bob', brief: 'b', fields: '[]' }
        ],
        docket_items: items,
        docket_findings: [],
        // Alice's login is in DOCKET_MANAGED_LOGINS (env below), so the app's key researches her lists
        docket_users: [{ _id: 'alice', login: 'alice' }]
    };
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
        },
        async delete(table: string, ids: string[]) {
            tables[table] = (tables[table] ?? []).filter(r => !ids.includes(r._id));
        }
    };
    return fake as typeof fake & InvokeDB;
}

function fake_client(events: SessionEvent[] = [], item_id = I1) {
    const created: Anthropic.Beta.Sessions.SessionCreateParams[] = [];
    let next = 1;
    const client = {
        created,
        beta: {
            sessions: {
                async create(params: Anthropic.Beta.Sessions.SessionCreateParams) {
                    created.push(params);
                    return { id: `sesn_new${next++}` };
                },
                async retrieve(id: string): Promise<SessionInfo> {
                    return {
                        id,
                        status: 'idle',
                        metadata: { item_id },
                        usage: { list_cost: { amount: '42', currency: 'USD' } }
                    };
                },
                events: {
                    async *list() {
                        yield* events;
                    }
                }
            },
            webhooks: {
                unwrap() {
                    throw new Error('not used');
                }
            }
        }
    };
    return client satisfies ResearchClient;
}

const env = {
    DOCKET_AGENT_ID: 'agent_1',
    DOCKET_ENVIRONMENT_ID: 'env_1',
    DOCKET_ITEM_BUDGET_USD: '1',
    DOCKET_MANAGED_LOGINS: 'alice'
};
const THIS_MONTH = new Date().toISOString();

function failed_item(id: string, extra: Record<string, unknown> = {}): Row {
    return {
        _id: id,
        list_id: L1,
        input: 'Acme',
        status: 'failed',
        error: 'Your credit balance is too low',
        session_id: 'sesn_old',
        cost_usd: 0.3,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: THIS_MONTH,
        ...extra
    };
}

test('retrying a failed item sets it back to new, clears the error and starts a session', async () => {
    const db = fake_db([failed_item(I1)]);
    const client = fake_client();
    const result = await retry_item(I1, 'alice', { db, client, env });
    assert.deepEqual(result, { ok: true, reset: 1, started: 1, waiting: 0, capped: false });
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0].metadata?.item_id, I1);
    const item = db.tables.docket_items[0];
    assert.equal(item.status, 'researching');
    assert.equal(item.error, '');
    assert.equal(item.session_id, 'sesn_new1');
    assert.equal(item.cost_usd, 0.3, 'the failed attempt keeps its cost');
});

test('a failed item on a runner’s list goes back to queued, and no session starts', async () => {
    const db = fake_db([failed_item(I1)]);
    db.tables.docket_lists[0].runner = 'local';
    const client = fake_client();
    const result = await retry_item(I1, 'alice', { db, client, env });
    assert.equal(result.ok && result.reset, 1);
    assert.equal(client.created.length, 0);
    assert.equal(db.tables.docket_items[0].status, 'queued');
    assert.equal(db.tables.docket_items[0].error, '');
});

test('only the list owner can retry, and another user’s item reads as missing', async () => {
    const db = fake_db([failed_item(I1)]);
    const client = fake_client();
    assert.deepEqual(await retry_item(I1, 'bob', { db, client, env }), {
        ok: false,
        error: 'That item no longer exists.'
    });
    assert.deepEqual(await retry_failed_items(L1, 'bob', { db, client, env }), {
        ok: false,
        error: 'That list no longer exists.'
    });
    assert.equal(client.created.length, 0);
    assert.equal(db.tables.docket_items[0].status, 'failed');
    assert.equal(db.tables.docket_items[0].error, 'Your credit balance is too low');
});

test('an item that is not failed is not retried', async () => {
    const db = fake_db([failed_item(I1, { status: 'done' })]);
    const client = fake_client();
    const result = await retry_item(I1, 'alice', { db, client, env });
    assert.equal(result.ok, false);
    assert.equal(client.created.length, 0);
    assert.equal(db.tables.docket_items[0].status, 'done');
});

test('a malformed item id reads as missing', async () => {
    const db = fake_db([failed_item(I1)]);
    const result = await retry_item('nope', 'alice', { db, client: fake_client(), env });
    assert.deepEqual(result, { ok: false, error: 'That item no longer exists.' });
});

test('Retry failed resets at most 10 failed items, oldest first, and leaves the others alone', async () => {
    const items: Row[] = [];
    for (let i = 0; i < 12; i++) {
        const id = `64c0000000000000000001${String(i).padStart(2, '0')}`;
        items.push(failed_item(id, { created_at: `2026-12-01T00:00:${String(i).padStart(2, '0')}Z` }));
    }
    items.push(failed_item(I2, { status: 'done' }));
    items.push(failed_item(B1, { list_id: L2 })); // Bob's
    const db = fake_db(items);
    const client = fake_client();
    const result = await retry_failed_items(L1, 'alice', { db, client, env: { ...env, DOCKET_MONTHLY_CAP_USD: '100' } });
    assert.deepEqual(result, { ok: true, reset: 10, started: 10, waiting: 0, capped: false });
    const status = (id: string) => db.tables.docket_items.find(r => r._id === id)?.status;
    for (let i = 0; i < 10; i++) assert.equal(status(items[i]._id), 'researching');
    assert.equal(status(items[10]._id), 'failed');
    assert.equal(status(items[11]._id), 'failed');
    assert.equal(status(I2), 'done');
    assert.equal(status(B1), 'failed');
});

test('a list with no failed items starts nothing', async () => {
    const db = fake_db([failed_item(I1, { status: 'new' })]);
    const client = fake_client();
    const result = await retry_failed_items(L1, 'alice', { db, client, env });
    assert.deepEqual(result, { ok: true, reset: 0, started: 0, waiting: 0, capped: false });
    assert.equal(client.created.length, 0);
});

test('the failed attempt’s cost counts toward the monthly cap', async () => {
    const db = fake_db([failed_item(I1), failed_item(I2, { created_at: '2026-12-02T00:00:00Z', cost_usd: 0.3 })]);
    const client = fake_client();
    const result = await retry_failed_items(L1, 'alice', {
        db,
        client,
        env: { ...env, DOCKET_MONTHLY_CAP_USD: '1.6' }
    });
    // 0.3 + 0.3 spent, room 1.0: one budget of $1 fits, the second doesn't
    assert.deepEqual(result, { ok: true, reset: 2, started: 1, waiting: 1, capped: true });
    assert.equal(db.tables.docket_items[0].status, 'researching');
    assert.equal(db.tables.docket_items[1].status, 'new');
});

test('a retried item adds its new session’s cost to the failed attempt’s when it finishes', async () => {
    const db = fake_db([failed_item(I1)]);
    const result = JSON.stringify({ summary: 'Acme makes anvils.', answers: {}, findings: [] });
    const events: SessionEvent[] = [
        { type: 'agent.message', content: [{ type: 'text', text: result }] },
        { type: 'session.status_idle', stop_reason: { type: 'end_turn' } }
    ];
    const client = fake_client(events);
    await retry_item(I1, 'alice', { db, client, env });
    const handled = await handle_session_event(
        { type: 'event', data: { type: 'session.status_idled', id: 'sesn_new1' } },
        { db, client, env }
    );
    assert.equal(handled, 'done');
    const item = db.tables.docket_items[0];
    assert.equal(item.status, 'done');
    assert.equal(item.cost_usd, 0.72, '$0.30 failed + $0.42 retry');
    // A second delivery of the same event adds nothing
    assert.equal(
        await handle_session_event(
            { type: 'event', data: { type: 'session.status_idled', id: 'sesn_new1' } },
            { db, client, env }
        ),
        'duplicate'
    );
    assert.equal(db.tables.docket_items[0].cost_usd, 0.72);
});

test('the month’s spend counts a running retry’s earlier cost on top of its budget', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    const rows = [
        { status: 'researching', cost_usd: 0.3, updated_at: '2026-12-15T00:00:00Z' },
        { status: 'new', cost_usd: 0.2, updated_at: '2026-12-15T00:00:00Z' }
    ];
    assert.equal(month_spend_usd(rows, 1, now), 1 + 0.3 + 0.2);
    assert.equal(add_costs(null, 0.42), 0.42);
    assert.equal(add_costs(0.1, 0.2), 0.3);
});
