import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    curl_example,
    HOUR_MS,
    hourly_room,
    idempotency_key,
    is_token_shaped,
    new_webhook_token,
    parse_webhook_body,
    read_body,
    request_origin,
    token_from,
    token_matches,
    webhook_url
} from '../lib/webhook.ts';

test('a new token is 32 random bytes, URL-safe', () => {
    const a = new_webhook_token();
    const b = new_webhook_token();
    assert.equal(Buffer.from(a, 'base64url').length, 32);
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(is_token_shaped(a));
    assert.notEqual(a, b);
});

test('token_matches compares the whole token and never matches an empty one', () => {
    const t = new_webhook_token();
    assert.ok(token_matches(t, t));
    assert.ok(!token_matches(t, new_webhook_token()));
    assert.ok(!token_matches(t.slice(0, -1), t));
    assert.ok(!token_matches('', ''));
    assert.ok(!token_matches(t, ''));
    assert.ok(!is_token_shaped(''));
    assert.ok(!is_token_shaped(t + 'x'));
    assert.ok(!is_token_shaped('a'.repeat(42) + '='));
});

test('token_from reads a Bearer header first, else the token parameter', () => {
    const url = new URL('https://x.test/api/lists/L1/items?token=from-query');
    assert.equal(token_from(new Headers({ authorization: 'Bearer abc' }), url), 'abc');
    assert.equal(token_from(new Headers({ authorization: 'bearer  abc ' }), url), 'abc');
    assert.equal(token_from(new Headers(), url), 'from-query');
    assert.equal(token_from(new Headers({ authorization: 'Basic abc' }), url), 'from-query');
    assert.equal(token_from(new Headers(), new URL('https://x.test/')), '');
});

test('idempotency_key is null without the header and checks its value', () => {
    assert.equal(idempotency_key(new Headers()), null);
    assert.deepEqual(idempotency_key(new Headers({ 'idempotency-key': ' abc-1 ' })), {
        ok: true,
        value: 'abc-1'
    });
    assert.equal(idempotency_key(new Headers({ 'idempotency-key': '' }))?.ok, false);
    assert.equal(idempotency_key(new Headers({ 'idempotency-key': 'a b' }))?.ok, false);
    assert.equal(idempotency_key(new Headers({ 'idempotency-key': 'k'.repeat(256) }))?.ok, false);
});

test('parse_webhook_body takes one input or a list of items, trimmed', () => {
    assert.deepEqual(parse_webhook_body('{"input": "  Acme  "}'), { ok: true, value: ['Acme'] });
    assert.deepEqual(parse_webhook_body('{"items": ["a", " b "]}'), { ok: true, value: ['a', 'b'] });
});

test('parse_webhook_body refuses bad bodies', () => {
    const bad = (text: string) => {
        const r = parse_webhook_body(text);
        assert.equal(r.ok, false, text);
        return r.ok ? [] : r.errors;
    };
    bad('not json');
    bad('[]');
    bad('null');
    bad('{}');
    bad('{"input": "a", "items": ["b"]}');
    bad('{"items": []}');
    bad('{"items": "a"}');
    bad('{"input": 5}');
    bad('{"input": "   "}');
    bad(JSON.stringify({ input: 'x'.repeat(2001) }));
    assert.match(bad(JSON.stringify({ items: ['a', 7, ''] })).join(' '), /Item 2.*Item 3/);
    assert.match(bad(JSON.stringify({ items: Array(51).fill('a') })).join(' '), /At most 50/);
    // The limits themselves are fine
    assert.equal(parse_webhook_body(JSON.stringify({ items: Array(50).fill('a') })).ok, true);
    assert.equal(parse_webhook_body(JSON.stringify({ input: 'x'.repeat(2000) })).ok, true);
});

test('read_body refuses a body past the limit, by its header or by what arrives', async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
        new Request('https://x.test/', { method: 'POST', body, headers });
    assert.deepEqual(await read_body(post('hello'), 10), { ok: true, text: 'hello' });
    assert.deepEqual(await read_body(post('x'.repeat(11)), 10), { ok: false, too_large: true });
    assert.deepEqual(await read_body(post('x', { 'content-length': '11' }), 10), {
        ok: false,
        too_large: true
    });
    // A body sent in chunks with no length
    const stream = new ReadableStream({
        start(c) {
            for (let i = 0; i < 5; i++) c.enqueue(new TextEncoder().encode('xxxx'));
            c.close();
        }
    });
    const chunked = new Request('https://x.test/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    assert.deepEqual(await read_body(chunked, 10), { ok: false, too_large: true });
    assert.deepEqual(await read_body(new Request('https://x.test/', { method: 'POST' })), {
        ok: true,
        text: ''
    });
});

test('hourly_room counts the last hour and says when enough items age out', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    const ago = (min: number) => new Date(now - min * 60_000).toISOString();
    const old = Array(500).fill(ago(61));
    assert.deepEqual(hourly_room(old, 100, now), { ok: true });
    const recent = [...Array(50).fill(ago(50)), ...Array(40).fill(ago(10))];
    assert.deepEqual(hourly_room(recent, 10, now), { ok: true });
    // 11 don't fit: one of the 50 from 50 minutes ago has to age out, in 10 minutes
    assert.deepEqual(hourly_room(recent, 11, now), { ok: false, used: 90, retry_after: 600 });
    // 61 need all 50 of those plus one from 10 minutes ago gone: in 50 minutes
    assert.deepEqual(hourly_room(recent, 61, now), { ok: false, used: 90, retry_after: 3000 });
    assert.deepEqual(hourly_room([], 101, now), { ok: false, used: 0, retry_after: HOUR_MS / 1000 });
    assert.deepEqual(hourly_room(['', 'nonsense'], 100, now), { ok: true });
});

test('the URL and the curl example name the list and carry the token', () => {
    const token = new_webhook_token();
    const url = webhook_url('https://docket.example', 'L 1', token);
    assert.equal(url, `https://docket.example/api/lists/L%201/items?token=${token}`);
    const curl = curl_example('https://docket.example', 'L1', token);
    assert.match(curl, /curl -X POST 'https:\/\/docket\.example\/api\/lists\/L1\/items'/);
    assert.ok(curl.includes(`Authorization: Bearer ${token}`));
    assert.ok(curl.includes('Idempotency-Key'));
});

test('request_origin uses the forwarded host and scheme', () => {
    const h = (init: Record<string, string>) => new Headers(init);
    assert.equal(request_origin(h({ host: 'localhost:3000' })), 'http://localhost:3000');
    assert.equal(request_origin(h({ host: 'docket.example' })), 'https://docket.example');
    assert.equal(
        request_origin(h({ host: 'internal', 'x-forwarded-host': 'docket.example', 'x-forwarded-proto': 'https' })),
        'https://docket.example'
    );
});
