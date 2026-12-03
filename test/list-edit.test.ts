import assert from 'node:assert/strict';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { field_lines, parse_field_lines, parse_fields } from '../lib/fields.ts';
import type { InvokeDB, QueryOptions, Row } from '../lib/invokedb.ts';
import { mapping_lines, parse_mapping_json, validate_source_form } from '../lib/invokedb-source.ts';
import { edit_list } from '../lib/list-edit.ts';
import { MAX_BRIEF, MAX_NAME, validate_list_form } from '../lib/lists.ts';

const L1 = '64b000000000000000000001';
const L2 = '64b000000000000000000002';
const MISSING = '64d000000000000000000000';

/** An in-memory InvokeDB with Alice's and Bob's lists, recording every write. */
function fake_db() {
    const tables: Record<string, Row[]> = {
        docket_lists: [
            {
                _id: L1,
                user_id: 'alice',
                name: 'Alice list',
                brief: 'Old brief',
                fields: JSON.stringify([
                    { name: 'employees', type: 'number', description: 'Head count' },
                    { name: 'website', type: 'url', description: '' }
                ]),
                webhook_token: 'tok',
                created_at: '2026-01-02'
            },
            { _id: L2, user_id: 'bob', name: 'Bob list', brief: 'b', fields: '[]', created_at: '2026-01-03' }
        ],
        docket_items: [
            {
                _id: 'I1',
                list_id: L1,
                input: 'Acme',
                status: 'done',
                answers: JSON.stringify({ employees: 12, website: 'https://acme.test' })
            }
        ],
        docket_findings: [{ _id: 'F1', item_id: 'I1', claim: 'c' }]
    };
    const writes: { op: string; table: string; rows: unknown }[] = [];
    const fake = {
        tables,
        writes,
        async query_all(table: string, options: QueryOptions = {}) {
            return (tables[table] ?? []).filter(row =>
                (options.filters ?? []).every(f => f.op === 'eq' && row[f.column] === f.value)
            );
        },
        async insert(table: string, rows: unknown) {
            writes.push({ op: 'insert', table, rows });
        },
        async delete(table: string, rows: unknown) {
            writes.push({ op: 'delete', table, rows });
        },
        async update(table: string, rows: Row[]) {
            writes.push({ op: 'update', table, rows });
            for (const change of rows) {
                const row = tables[table]?.find(r => r._id === change._id);
                if (row) Object.assign(row, change);
            }
        }
    };
    return fake as typeof fake & InvokeDB;
}

const form = {
    name: '  Seed fintechs ',
    brief: ' What they do and who funds them ',
    fields: 'employees | number | Head count\nfounded | date'
};

test("the owner can change a list's name, brief and fields", async () => {
    const db = fake_db();
    const result = await edit_list(L1, 'alice', form, db);
    assert.ok(result.ok);
    const row = db.tables.docket_lists[0];
    assert.equal(row.name, 'Seed fintechs');
    assert.equal(row.brief, 'What they do and who funds them');
    assert.deepEqual(parse_fields(row.fields), [
        { name: 'employees', type: 'number', description: 'Head count' },
        { name: 'founded', type: 'date', description: '' }
    ]);
    // Nothing else on the list changes
    assert.equal(row.user_id, 'alice');
    assert.equal(row.webhook_token, 'tok');
});

test('editing a list writes only the list row: items keep their answers and findings', async () => {
    const db = fake_db();
    // "website" is taken away
    assert.ok((await edit_list(L1, 'alice', form, db)).ok);
    assert.deepEqual(
        db.writes.map(w => [w.op, w.table]),
        [['update', 'docket_lists']]
    );
    assert.deepEqual(JSON.parse(String(db.tables.docket_items[0].answers)), {
        employees: 12,
        website: 'https://acme.test'
    });
    assert.equal(db.tables.docket_findings.length, 1);
});

test("another user can't change the list: it reads as missing and nothing is written", async () => {
    const db = fake_db();
    const result = await edit_list(L1, 'bob', form, db);
    assert.deepEqual(result, { ok: false, errors: ['That list no longer exists.'] });
    assert.deepEqual(db.writes, []);
    assert.equal(db.tables.docket_lists[0].name, 'Alice list');
    // Nor with no user, a missing list or a malformed id
    for (const [id, user] of [
        [L1, ''],
        [MISSING, 'alice'],
        ['not-an-id', 'alice']
    ]) {
        assert.equal((await edit_list(id, user, form, db)).ok, false, `${id} as ${JSON.stringify(user)}`);
    }
    assert.deepEqual(db.writes, []);
});

test('invalid input gives the same errors as making a list, and saves nothing', async () => {
    const cases = [
        { name: '', brief: '', fields: '' },
        { name: 'x'.repeat(MAX_NAME + 1), brief: 'x'.repeat(MAX_BRIEF + 1), fields: '' },
        { name: 'n', brief: 'b', fields: 'a | colour\na\n | text' },
        { name: 42, brief: null, fields: undefined }
    ];
    for (const values of cases) {
        const db = fake_db();
        const expected = validate_list_form(values);
        assert.equal(expected.ok, false);
        const result = await edit_list(L1, 'alice', values, db);
        assert.deepEqual(result, expected);
        assert.deepEqual(db.writes, []);
    }
});

test("invalid input isn't checked against the database first", async () => {
    const fail = async () => assert.fail('InvokeDB was called');
    const none = { query_all: fail, update: fail, insert: fail } as unknown as InvokeDB;
    const result = await edit_list(L1, 'alice', { name: '', brief: 'b', fields: '' }, none);
    assert.equal(result.ok, false);
});

test('a database error is thrown for the action to report', async () => {
    const db = fake_db();
    db.update = async () => {
        throw new Error('HTTP 500');
    };
    await assert.rejects(edit_list(L1, 'alice', form, db), /HTTP 500/);
});

/** Alice's list, watching an InvokeDB table that writes both fields back. */
function watched_db() {
    const db = fake_db();
    Object.assign(db.tables.docket_lists[0], {
        invokedb_table: 'leads',
        invokedb_input_columns: JSON.stringify(['company']),
        invokedb_answer_columns: JSON.stringify({ employees: 'Head count', website: 'Site' }),
        invokedb_key: 'enc-key',
        invokedb_secret: 'enc-secret'
    });
    return db;
}

test('taking away a field written back to InvokeDB drops it from the mapping and says so', async () => {
    const db = watched_db();
    // "website" is taken away
    const result = await edit_list(L1, 'alice', form, db);
    assert.ok(result.ok);
    assert.deepEqual(result.dropped_answer_columns, ['website']);
    // One write, with the fields and the trimmed mapping together
    assert.deepEqual(
        db.writes.map(w => [w.op, w.table]),
        [['update', 'docket_lists']]
    );
    const row = db.tables.docket_lists[0];
    assert.deepEqual(parse_mapping_json(row.invokedb_answer_columns), { employees: 'Head count' });
    // The rest of the settings stay
    assert.equal(row.invokedb_table, 'leads');
    assert.equal(row.invokedb_key, 'enc-key');
    assert.equal(row.invokedb_secret, 'enc-secret');
    // The panel, filled from what's saved, saves again
    const again = validate_source_form(
        {
            table: row.invokedb_table,
            input_columns: 'company',
            answer_columns: mapping_lines(parse_mapping_json(row.invokedb_answer_columns))
        },
        result.value.fields,
        { key: true, secret: true }
    );
    assert.ok(again.ok, again.ok ? '' : again.errors.join(' '));
});

test('a mapped field renamed only in case keeps its column, under the new spelling', async () => {
    const db = watched_db();
    const result = await edit_list(L1, 'alice', { ...form, fields: 'Employees | number\nWebsite | url' }, db);
    assert.ok(result.ok);
    assert.deepEqual(result.dropped_answer_columns, []);
    assert.deepEqual(parse_mapping_json(db.tables.docket_lists[0].invokedb_answer_columns), {
        Employees: 'Head count',
        Website: 'Site'
    });
});

test("the mapping isn't written when no mapped field changes, nor on a list that watches nothing", async () => {
    const watched = watched_db();
    const keep = { ...form, fields: 'employees | number\nwebsite | url\nfounded | date' };
    const result = await edit_list(L1, 'alice', keep, watched);
    assert.ok(result.ok);
    assert.deepEqual(result.dropped_answer_columns, []);
    assert.equal('invokedb_answer_columns' in (watched.writes[0].rows as Row[])[0], false);

    const plain = fake_db();
    const plain_result = await edit_list(L1, 'alice', form, plain);
    assert.ok(plain_result.ok);
    assert.deepEqual(plain_result.dropped_answer_columns, []);
    assert.equal('invokedb_answer_columns' in (plain.writes[0].rows as Row[])[0], false);
});

test('field_lines gives back the lines the form parses into the same fields', () => {
    const fields = [
        { name: 'employees', type: 'number' as const, description: 'Head count' },
        { name: 'website', type: 'url' as const, description: '' },
        { name: 'notes', type: 'text' as const, description: 'Anything | else' }
    ];
    const lines = field_lines(fields);
    assert.equal(lines, 'employees | number | Head count\nwebsite | url\nnotes | text | Anything | else');
    assert.deepEqual(parse_field_lines(lines), fields);
    assert.equal(field_lines([]), '');
});
