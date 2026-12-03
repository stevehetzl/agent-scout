import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
    cell_value,
    invokedb_webhook_url,
    mapping_lines,
    parse_columns_json,
    parse_delivery,
    parse_mapping_json,
    reconcile_answer_columns,
    row_input,
    sign_delivery,
    validate_source_form,
    verify_signature,
    write_back_row
} from '../lib/invokedb-source.ts';

const SECRET = 'whsec_test_0123456789';
const BODY = JSON.stringify({
    id: 'd1',
    event: 'row.created',
    created_at: '2026-12-03T10:00:00.000Z',
    webhook_id: 'w1',
    table: { id: 7, name: 'leads' },
    rows: [{ _id: 'r1', company: 'Acme', website: 'acme.com' }]
});
const NOW = 1_780_000_000_000;
const T = Math.floor(NOW / 1000);

// ---------- Signatures ----------

test('a good signature passes, computed as HMAC-SHA256 of "<t>.<body>"', () => {
    const hex = createHmac('sha256', SECRET).update(`${T}.${BODY}`).digest('hex');
    assert.equal(sign_delivery(BODY, SECRET, T), `t=${T},v1=${hex}`);
    assert.deepEqual(verify_signature(BODY, `t=${T},v1=${hex}`, SECRET, NOW), { ok: true });
});

test('any one of several v1 values may match', () => {
    const good = sign_delivery(BODY, SECRET, T).split('v1=')[1];
    const other = sign_delivery(BODY, 'old-secret', T).split('v1=')[1];
    assert.deepEqual(verify_signature(BODY, `t=${T},v1=${other},v1=${good}`, SECRET, NOW), { ok: true });
    assert.deepEqual(verify_signature(BODY, `t=${T}, v1=${good.toUpperCase()}`, SECRET, NOW), { ok: true });
});

test('a bad signature is refused: another secret, a changed body, a changed t', () => {
    const mismatch = { ok: false, reason: 'mismatch' };
    assert.deepEqual(verify_signature(BODY, sign_delivery(BODY, 'wrong', T), SECRET, NOW), mismatch);
    assert.deepEqual(verify_signature(BODY + ' ', sign_delivery(BODY, SECRET, T), SECRET, NOW), mismatch);
    const hex = sign_delivery(BODY, SECRET, T).split('v1=')[1];
    assert.deepEqual(verify_signature(BODY, `t=${T + 1},v1=${hex}`, SECRET, NOW), mismatch);
    assert.deepEqual(verify_signature(BODY, sign_delivery(BODY, SECRET, T), '', NOW), mismatch);
});

test('a stale or future signature is refused, within 5 minutes it passes', () => {
    for (const offset of [-301, 301, -3600]) {
        const t = T + offset;
        assert.deepEqual(verify_signature(BODY, sign_delivery(BODY, SECRET, t), SECRET, NOW), {
            ok: false,
            reason: 'stale'
        });
    }
    for (const offset of [-300, 299]) {
        const t = T + offset;
        assert.deepEqual(verify_signature(BODY, sign_delivery(BODY, SECRET, t), SECRET, NOW), { ok: true });
    }
});

test('a missing or malformed header is refused', () => {
    assert.deepEqual(verify_signature(BODY, null, SECRET, NOW), { ok: false, reason: 'missing' });
    assert.deepEqual(verify_signature(BODY, '', SECRET, NOW), { ok: false, reason: 'missing' });
    for (const header of ['garbage', `t=${T}`, 'v1=' + 'a'.repeat(64), `t=abc,v1=${'a'.repeat(64)}`, `t=${T},v1=xyz`]) {
        assert.deepEqual(verify_signature(BODY, header, SECRET, NOW), { ok: false, reason: 'malformed' }, header);
    }
});

// ---------- Deliveries ----------

test('a delivery is read with its event, table and rows', () => {
    const parsed = parse_delivery(BODY);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.id, 'd1');
    assert.equal(parsed.value.event, 'row.created');
    assert.deepEqual(parsed.value.table, { id: 7, name: 'leads' });
    assert.deepEqual(parsed.value.rows, [{ _id: 'r1', company: 'Acme', website: 'acme.com' }]);
});

test('a ping has no table; rows without a string _id are dropped; bad bodies are refused', () => {
    const ping = parse_delivery(JSON.stringify({ id: 'd2', event: 'ping', table: null, rows: [] }));
    assert.ok(ping.ok);
    assert.equal(ping.value.table, null);
    const rows = parse_delivery(
        JSON.stringify({ event: 'row.created', rows: [{ _id: 5 }, null, { name: 'x' }, { _id: 'ok' }] })
    );
    assert.ok(rows.ok);
    assert.deepEqual(rows.value.rows, [{ _id: 'ok' }]);
    assert.equal(parse_delivery('not json').ok, false);
    assert.equal(parse_delivery('[]').ok, false);
    assert.equal(parse_delivery('{"rows": []}').ok, false);
});

test("a row's item text joins its columns, skips empty ones and fits on one line", () => {
    const row = { _id: 'r1', company: ' Acme\nCorp ', website: 'acme.com', size: 50, note: null };
    assert.equal(row_input(row, ['company', 'website']), 'Acme Corp, acme.com');
    assert.equal(row_input(row, ['note', 'size', 'missing']), '50');
    assert.equal(row_input(row, ['note']), '');
    assert.equal(row_input({ _id: 'r', a: 'x'.repeat(3000) }, ['a']).length, 2000);
});

// ---------- The mapping and the write-back ----------

test('answers become cells: text and numbers kept, yes/no, JSON, and not-found left alone', () => {
    assert.equal(cell_value('text'), 'text');
    assert.equal(cell_value(42), 42);
    assert.equal(cell_value(true), 'yes');
    assert.equal(cell_value(false), 'no');
    assert.equal(cell_value(['a', 'b']), '["a","b"]');
    assert.equal(cell_value(null), undefined);
    assert.equal(cell_value(undefined), undefined);
});

test('the write-back row has the mapped answers in their columns, and nothing else', () => {
    const answers = { employees: 120, website: 'https://acme.com', public: false, ceo: null, extra: 'x' };
    const mapping = { employees: 'Head count', public: 'Listed', ceo: 'CEO', missing: 'M' };
    assert.deepEqual(write_back_row('r1', answers, mapping), { _id: 'r1', 'Head count': 120, Listed: 'no' });
    assert.equal(write_back_row('r1', { ceo: null }, { ceo: 'CEO' }), null);
    assert.equal(write_back_row('r1', answers, {}), null);
    assert.equal(write_back_row('', answers, mapping), null);
    // A mapping to _id never overwrites the row's id
    assert.deepEqual(write_back_row('r1', { employees: 5, website: 'w' }, { employees: '_id', website: 'Site' }), {
        _id: 'r1',
        Site: 'w'
    });
});

test('the stored columns and mapping read back, and anything else reads as empty', () => {
    assert.deepEqual(parse_columns_json('["company","website"]'), ['company', 'website']);
    assert.deepEqual(parse_columns_json('{"a":1}'), []);
    assert.deepEqual(parse_columns_json('nope'), []);
    assert.deepEqual(parse_columns_json(undefined), []);
    assert.deepEqual(parse_mapping_json('{"employees":"Head count","x":5}'), { employees: 'Head count' });
    assert.deepEqual(parse_mapping_json('[]'), {});
    assert.deepEqual(parse_mapping_json(''), {});
    assert.equal(mapping_lines({ employees: 'Head count', ceo: 'CEO' }), 'employees | Head count\nceo | CEO');
});

test('reconcile_answer_columns keeps fields still on the list, matched case-insensitively', () => {
    const mapping = { employees: 'Head count', ceo: 'Boss', website: 'Site' };
    assert.deepEqual(reconcile_answer_columns(mapping, [{ name: 'Employees' }, { name: 'ceo' }, { name: 'new' }]), {
        answer_columns: { Employees: 'Head count', ceo: 'Boss' },
        dropped: ['website']
    });
    assert.deepEqual(reconcile_answer_columns(mapping, []), {
        answer_columns: {},
        dropped: ['employees', 'ceo', 'website']
    });
    assert.deepEqual(reconcile_answer_columns({}, [{ name: 'x' }]), { answer_columns: {}, dropped: [] });
});

const FIELDS = [{ name: 'employees' }, { name: 'CEO' }];
const NONE = { key: false, secret: false };

test('the settings form is checked and read', () => {
    const checked = validate_source_form(
        {
            table: ' leads ',
            input_columns: 'company, website,, company',
            answer_columns: 'Employees | Head count\n\nceo|Chief | exec',
            key: ' ik_live_abc ',
            secret: 'whsec_x'
        },
        FIELDS,
        NONE
    );
    assert.deepEqual(checked, {
        ok: true,
        value: {
            table: 'leads',
            input_columns: ['company', 'website'],
            answer_columns: { employees: 'Head count', CEO: 'Chief | exec' },
            key: 'ik_live_abc',
            secret: 'whsec_x'
        }
    });
});

test('the key and the secret may be left empty only when one is stored', () => {
    const form = { table: 't', input_columns: 'a' };
    const missing = validate_source_form(form, FIELDS, NONE);
    assert.equal(missing.ok, false);
    assert.equal(!missing.ok && missing.errors.length, 2);
    const kept = validate_source_form(form, FIELDS, { key: true, secret: true });
    assert.ok(kept.ok);
    assert.equal(kept.value.key, null);
    assert.equal(kept.value.secret, null);
});

test('the settings form refuses a missing table or columns, unknown fields and clashes', () => {
    const result = validate_source_form(
        {
            table: '',
            input_columns: ' , ',
            answer_columns: 'revenue | Revenue\nemployees |\nCEO | _id\nemployees | A\nCEO | A',
            key: 'has space',
            secret: 's'
        },
        FIELDS,
        NONE
    );
    assert.equal(result.ok, false);
    const errors = !result.ok ? result.errors.join('\n') : '';
    assert.match(errors, /Name the InvokeDB table/);
    assert.match(errors, /at least one column/);
    assert.match(errors, /"revenue" is not one of the list's fields/);
    assert.match(errors, /Field "employees": name the column/);
    assert.match(errors, /_id column can't be written/);
    assert.match(errors, /doesn't look like an API key/);
    // The key typed is never echoed in an error
    assert.ok(!errors.includes('has space'));
});

test('the webhook URL points at the list', () => {
    assert.equal(
        invokedb_webhook_url('https://docket.test', 'abc123'),
        'https://docket.test/api/lists/abc123/invokedb'
    );
});
