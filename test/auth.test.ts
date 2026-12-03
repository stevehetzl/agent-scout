import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
    allowed_logins,
    github_authorize_url,
    is_allowed,
    owns,
    same,
    session_secret,
    sign_session,
    SESSION_DAYS,
    verify_session
} from '../lib/auth.ts';

const SECRET = 'test-session-secret-0123456789abcdef';
const USER = { id: 'u1', login: 'octocat' };
const NOW = Date.UTC(2026, 11, 1);
const DAY = 24 * 60 * 60 * 1000;

test('a signed session verifies and gives back the user', () => {
    const token = sign_session(USER, SECRET, NOW);
    assert.deepEqual(verify_session(token, SECRET, NOW + DAY), USER);
});

test('a session expires after SESSION_DAYS', () => {
    const token = sign_session(USER, SECRET, NOW);
    assert.ok(verify_session(token, SECRET, NOW + SESSION_DAYS * DAY - 1000));
    assert.equal(verify_session(token, SECRET, NOW + SESSION_DAYS * DAY), null);
});

test('a session signed with another secret is refused', () => {
    const token = sign_session(USER, 'another-secret-0123456789abcdef-xyz', NOW);
    assert.equal(verify_session(token, SECRET, NOW), null);
});

test('a session whose payload was changed is refused', () => {
    const token = sign_session(USER, SECRET, NOW);
    const [, signature] = token.split('.');
    const forged = Buffer.from(
        JSON.stringify({ id: 'u2', login: 'someone-else', exp: NOW / 1000 + 3600 })
    ).toString('base64url');
    assert.equal(verify_session(`${forged}.${signature}`, SECRET, NOW), null);
});

test('missing or malformed sessions are refused', () => {
    for (const token of [undefined, '', 'abc', 'a.b', 'a.b.c', '.', `${'x'.repeat(10)}.`]) {
        assert.equal(verify_session(token, SECRET, NOW), null, String(token));
    }
});

test('a correctly signed payload without a user is refused', () => {
    for (const payload of [{ login: 'x', exp: 9e9 }, { id: 'u1', exp: 9e9 }, { id: 'u1', login: 'x' }, []]) {
        const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
        const sig = createHmac('sha256', SECRET).update(data).digest('base64url');
        assert.equal(verify_session(`${data}.${sig}`, SECRET, NOW), null, JSON.stringify(payload));
    }
});

test('the session secret must be set and at least 32 characters', () => {
    assert.throws(() => session_secret(undefined), /DOCKET_SESSION_SECRET/);
    assert.throws(() => session_secret('short'), /DOCKET_SESSION_SECRET/);
    assert.equal(session_secret(SECRET), SECRET);
    // The error never repeats the secret
    assert.throws(() => session_secret('short-secret-value'), (e: Error) => !e.message.includes('short-secret-value'));
});

test('same compares strings', () => {
    assert.ok(same('abc', 'abc'));
    assert.ok(!same('abc', 'abd'));
    assert.ok(!same('abc', 'abcd'));
});

test('the allow-list is comma-separated, trimmed and case-insensitive', () => {
    const allowed = allowed_logins(' Octocat , hubot,,');
    assert.deepEqual([...allowed], ['octocat', 'hubot']);
    assert.ok(is_allowed('octocat', allowed));
    assert.ok(is_allowed('OctoCat', allowed));
    assert.ok(is_allowed('hubot', allowed));
    assert.ok(!is_allowed('mallory', allowed));
    assert.ok(!is_allowed('', allowed));
});

test('an empty or unset allow-list lets nobody in', () => {
    for (const value of [undefined, '', ' , ']) {
        const allowed = allowed_logins(value);
        assert.equal(allowed.size, 0);
        assert.ok(!is_allowed('octocat', allowed));
    }
});

test('a list belongs only to the user in its user_id', () => {
    assert.ok(owns('u1', { user_id: 'u1' }));
    assert.ok(!owns('u2', { user_id: 'u1' }));
    // A list without an owner belongs to nobody, and nobody's id owns anything
    assert.ok(!owns('u1', { user_id: '' }));
    assert.ok(!owns('', { user_id: '' }));
    assert.ok(!owns('', { user_id: 'u1' }));
});

test('the GitHub authorize URL carries the client id, callback and state', () => {
    const url = new URL(github_authorize_url('cid', 'https://app.example/auth/callback', 'st'));
    assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(url.searchParams.get('client_id'), 'cid');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example/auth/callback');
    assert.equal(url.searchParams.get('state'), 'st');
    assert.equal(url.searchParams.get('scope'), null);
});
