import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse_field_lines, parse_fields } from '../lib/fields.ts';
import {
    count_by_status,
    current_counts,
    MAX_COUNT_AGE_MS,
    parse_answers,
    parse_counts,
    parse_item_lines,
    validate_list_form
} from '../lib/lists.ts';
import { TABLE, TABLES } from '../lib/schema.ts';

test('pasted lines become trimmed items, blank lines ignored', () => {
    const result = parse_item_lines('  Acme Corp, acme.com \n\n\r\nGlobex\r\n   \n Initech');
    assert.deepEqual(result, { ok: true, value: ['Acme Corp, acme.com', 'Globex', 'Initech'] });
});

test('no items is an error', () => {
    assert.equal(parse_item_lines(' \n\n ').ok, false);
    assert.equal(parse_item_lines(undefined).ok, false);
});

test('at most 200 items at once', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `item ${i}`).join('\n');
    const ok = parse_item_lines(lines(200));
    assert.ok(ok.ok && ok.value.length === 200);
    const too_many = parse_item_lines(lines(201));
    assert.equal(too_many.ok, false);
    assert.match(!too_many.ok ? too_many.errors[0] : '', /200/);
});

test('a valid list form', () => {
    const result = validate_list_form({
        name: '  Leads ',
        brief: 'What they do',
        fields: 'employees | number | Head count\nwebsite|URL\n\nnotes'
    });
    assert.deepEqual(result, {
        ok: true,
        value: {
            name: 'Leads',
            brief: 'What they do',
            fields: [
                { name: 'employees', type: 'number', description: 'Head count' },
                { name: 'website', type: 'url', description: '' },
                { name: 'notes', type: 'text', description: '' }
            ]
        }
    });
});

test('name 1 to 100 characters, brief 1 to 4000', () => {
    assert.equal(validate_list_form({ name: 'x'.repeat(100), brief: 'y'.repeat(4000) }).ok, true);
    const empty = validate_list_form({ name: ' ', brief: '' });
    assert.equal(empty.ok, false);
    assert.equal(!empty.ok && empty.errors.length, 2);
    assert.equal(validate_list_form({ name: 'x'.repeat(101), brief: 'b' }).ok, false);
    assert.equal(validate_list_form({ name: 'n', brief: 'y'.repeat(4001) }).ok, false);
});

test('invalid fields are rejected', () => {
    const bad = (fields: string) => validate_list_form({ name: 'n', brief: 'b', fields });
    assert.equal(bad('size | huge').ok, false); // unknown type
    assert.equal(bad('a | text\nA | number').ok, false); // the same name twice
    assert.equal(bad(' | number').ok, false); // no name
    assert.equal(bad(`${'x'.repeat(61)} | text`).ok, false);
    assert.equal(bad(Array.from({ length: 31 }, (_, i) => `f${i}`).join('\n')).ok, false);
    const result = bad('size | huge');
    assert.match(!result.ok ? result.errors.join(' ') : '', /size/);
});

test('a field description may contain a pipe', () => {
    assert.deepEqual(parse_field_lines('stack | text | front end | back end'), [
        { name: 'stack', type: 'text', description: 'front end | back end' }
    ]);
});

test('parse_fields reads stored JSON safely', () => {
    const fields = [{ name: 'size', type: 'number', description: 'Head count' }];
    assert.deepEqual(parse_fields(JSON.stringify(fields)), fields);
    assert.deepEqual(parse_fields('not json'), []);
    assert.deepEqual(parse_fields('{"name":"x"}'), []);
    assert.deepEqual(parse_fields(''), []);
    assert.deepEqual(parse_fields(undefined), []);
    assert.deepEqual(parse_fields(42), []);
    assert.deepEqual(
        parse_fields('[{"name":"ok","type":"url"},{"name":"bad","type":"huge"},null,{"type":"text"}]'),
        [{ name: 'ok', type: 'url', description: '' }]
    );
});

test('parse_answers reads an object, else {}', () => {
    assert.deepEqual(parse_answers('{"size":12}'), { size: 12 });
    assert.deepEqual(parse_answers('[1]'), {});
    assert.deepEqual(parse_answers('null'), {});
    assert.deepEqual(parse_answers('{'), {});
    assert.deepEqual(parse_answers(undefined), {});
});

test('items are counted by status, unknown as new', () => {
    assert.deepEqual(
        count_by_status([
            { status: 'done' },
            { status: 'done' },
            { status: 'odd' },
            {},
            { status: 'failed' },
            { status: 'queued' }
        ]),
        { new: 2, queued: 1, researching: 0, done: 2, failed: 1 }
    );
});

test('stored counts are read back only when every status is a whole number', () => {
    const counts = { new: 1, queued: 0, researching: 0, done: 3, failed: 2 };
    assert.deepEqual(parse_counts(JSON.stringify(counts)), counts);
    assert.deepEqual(parse_counts(JSON.stringify({ ...counts, odd: 9 })), counts);
    for (const bad of [
        undefined,
        '',
        '{',
        '[]',
        'null',
        '5',
        JSON.stringify({ new: 1, queued: 0, researching: 0, done: 3 }),
        // Counted before items could be queued: counted again
        JSON.stringify({ new: 1, researching: 0, done: 3, failed: 2 }),
        JSON.stringify({ ...counts, done: -1 }),
        JSON.stringify({ ...counts, done: 1.5 }),
        JSON.stringify({ ...counts, done: '3' })
    ]) {
        assert.equal(parse_counts(bad), null, String(bad));
    }
});

test('stored counts are current until the items change or they get old', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    const counts = { new: 1, queued: 0, researching: 0, done: 3, failed: 2 };
    const row = { item_counts: JSON.stringify(counts), counted_at: '2026-12-03T11:30:00Z' };
    assert.deepEqual(current_counts(row, now), counts);
    // Changed before the count
    assert.deepEqual(current_counts({ ...row, items_changed_at: '2026-12-03T11:29:59Z' }, now), counts);
    // Changed at or after it
    assert.equal(current_counts({ ...row, items_changed_at: '2026-12-03T11:30:00Z' }, now), null);
    assert.equal(current_counts({ ...row, items_changed_at: '2026-12-03T11:45:00Z' }, now), null);
    assert.equal(current_counts({ ...row, items_changed_at: 'garbage' }, now), null);
    // Never counted, unreadable, too old, or from the future
    assert.equal(current_counts({}, now), null);
    assert.equal(current_counts({ ...row, item_counts: '{' }, now), null);
    assert.equal(current_counts({ ...row, counted_at: undefined }, now), null);
    assert.equal(current_counts({ ...row, counted_at: 'garbage' }, now), null);
    assert.equal(
        current_counts({ ...row, counted_at: new Date(now - MAX_COUNT_AGE_MS).toISOString() }, now),
        null
    );
    assert.deepEqual(
        current_counts({ ...row, counted_at: new Date(now - MAX_COUNT_AGE_MS + 1).toISOString() }, now),
        counts
    );
    assert.equal(current_counts({ ...row, counted_at: '2026-12-03T12:00:01Z' }, now), null);
});

test('the schema has the tables the app uses', () => {
    const names = TABLES.map(t => t.name);
    assert.deepEqual(names, Object.values(TABLE));
    for (const t of TABLES) {
        const columns = t.columns.map(c => c.name);
        assert.equal(new Set(columns).size, columns.length, `${t.name} has a duplicate column`);
        assert.ok(columns.includes('created_at'));
    }
    const items = TABLES.find(t => t.name === 'docket_items');
    assert.equal(items?.columns.find(c => c.name === 'cost_usd')?.type, 'number');
    const lists = TABLES.find(t => t.name === 'docket_lists');
    assert.equal(lists?.columns.find(c => c.name === 'user_id')?.type, 'string');
    assert.equal(lists?.columns.find(c => c.name === 'webhook_token')?.type, 'string');
    const requests = TABLES.find(t => t.name === 'docket_webhook_requests');
    assert.deepEqual(
        requests?.columns.map(c => `${c.name}:${c.type}`),
        ['list_id:string', 'key:string', 'claim:string', 'status:number', 'response:string', 'created_at:date']
    );
    const users = TABLES.find(t => t.name === 'docket_users');
    assert.deepEqual(
        users?.columns.map(c => `${c.name}:${c.type}`),
        ['github_id:number', 'login:string', 'created_at:date', 'demo:number']
    );
    assert.equal(lists?.columns.find(c => c.name === 'demo')?.type, 'number');
});
