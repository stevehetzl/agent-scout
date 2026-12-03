import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { encrypt } from '../lib/crypto.ts';
import type { List } from '../lib/data.ts';
import { InvokeDBError, type InvokeDB, type Row } from '../lib/invokedb.ts';
import { write_back } from '../lib/write-back.ts';

// No live calls: the user's InvokeDB is a fake that records its updates, and the app's database
// is a fake holding the item.

const KEY = randomBytes(32);
const USER_KEY = 'ik_user_' + randomBytes(8).toString('hex');

function app_db(items: Row[]) {
    const fake = {
        items,
        async update(_table: string, rows: Row[]) {
            for (const change of rows) {
                const row = items.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        }
    };
    return fake as typeof fake & InvokeDB;
}

function source_client(fail?: InvokeDBError | Error) {
    const calls: { key: string; table: string; rows: Row[] }[] = [];
    const make = (key: string) =>
        ({
            async update(table: string, rows: Row[]) {
                if (fail) throw fail;
                calls.push({ key, table, rows });
            }
        }) as unknown as InvokeDB;
    return { calls, make };
}

const list = (overrides: Partial<NonNullable<List['source']>> = {}): Pick<List, 'source'> => ({
    source: {
        table: 'leads',
        input_columns: ['company'],
        answer_columns: { employees: 'Head count', public: 'Listed' },
        key: encrypt(USER_KEY, KEY),
        secret: encrypt('whsec', KEY),
        ...overrides
    }
});

const item = (overrides: Partial<Row> = {}) => ({
    _id: 'I1',
    id: 'I1',
    list_id: 'L1',
    source_row_id: 'r1',
    writeback_error: '',
    ...overrides
});

test('the mapped answers are written to the source row with the user’s key', async () => {
    const { calls, make } = source_client();
    const it = item();
    const db = app_db([it]);
    const result = await write_back(it, list(), { employees: 120, public: true, other: 'x' }, {
        db,
        source_client: make,
        encryption_key: KEY
    });
    assert.equal(result, 'written');
    assert.deepEqual(calls, [
        { key: USER_KEY, table: 'leads', rows: [{ _id: 'r1', 'Head count': 120, Listed: 'yes' }] }
    ]);
});

test('an earlier write-back error is cleared once the answers are written', async () => {
    const { make } = source_client();
    const it = item({ writeback_error: 'old' });
    const db = app_db([it]);
    await write_back(it, list(), { employees: 1 }, { db, source_client: make, encryption_key: KEY });
    assert.equal(it.writeback_error, '');
});

test('nothing is written for an item not from a table, no mapping, or no answers', async () => {
    const { calls, make } = source_client();
    const d = { db: app_db([]), source_client: make, encryption_key: KEY };
    assert.equal(await write_back(item({ source_row_id: '' }), list(), { employees: 1 }, d), 'nothing');
    assert.equal(await write_back(item(), { source: null }, { employees: 1 }, d), 'nothing');
    assert.equal(await write_back(item(), list({ answer_columns: {} }), { employees: 1 }, d), 'nothing');
    assert.equal(await write_back(item(), list(), { employees: null }, d), 'nothing');
    assert.equal(calls.length, 0);
});

test('a failed write-back is saved on the item, never throws, and never shows the key', async () => {
    const failures: [InvokeDBError | Error, RegExp][] = [
        [new InvokeDBError(`update leads: HTTP 403 bad key ${USER_KEY}`, { status: 403 }), /refused the API key \(HTTP 403\)/],
        [new InvokeDBError('update leads: HTTP 422 no column', { status: 422 }), /HTTP 422/],
        [new InvokeDBError('update leads: fetch failed'), /could not be reached/]
    ];
    for (const [fail, message] of failures) {
        const { make } = source_client(fail);
        const it = item();
        const db = app_db([it]);
        const result = await write_back(it, list(), { employees: 1 }, { db, source_client: make, encryption_key: KEY });
        assert.equal(result, 'failed');
        assert.match(String(it.writeback_error), message);
        assert.match(String(it.writeback_error), /"leads"/);
        assert.ok(!String(it.writeback_error).includes(USER_KEY));
    }
});

test('a key that cannot be decrypted is a failed write-back, not a thrown error', async () => {
    const { calls, make } = source_client();
    const it = item();
    const db = app_db([it]);
    const result = await write_back(it, list(), { employees: 1 }, {
        db,
        source_client: make,
        encryption_key: randomBytes(32)
    });
    assert.equal(result, 'failed');
    assert.match(String(it.writeback_error), /API key could not be read/);
    assert.equal(calls.length, 0);
});

test('a failure to save the write-back error is logged, not thrown', async () => {
    const { make } = source_client(new InvokeDBError('x', { status: 500 }));
    const db = {
        async update() {
            throw new Error('app db down');
        }
    } as unknown as InvokeDB;
    assert.equal(
        await write_back(item(), list(), { employees: 1 }, { db, source_client: make, encryption_key: KEY }),
        'failed'
    );
});
