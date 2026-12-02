import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitHubError, github_user } from '../lib/github.ts';

const SECRET = 'gh_client_secret_value';
const TOKEN = 'gho_access_token_value';

type Call = { url: string; init: RequestInit };

function fake_fetch(responses: Response[]) {
    const calls: Call[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        const next = responses.shift();
        if (!next) throw new Error('unexpected fetch');
        return next;
    }) as typeof globalThis.fetch;
    return { fetch, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const options = (fetch: typeof globalThis.fetch) => ({ client_id: 'cid', client_secret: SECRET, fetch });

test('github_user trades the code for a token and reads the user', async () => {
    const { fetch, calls } = fake_fetch([
        json({ access_token: TOKEN, token_type: 'bearer' }),
        json({ id: 583231, login: 'octocat', name: 'The Octocat' })
    ]);
    const user = await github_user('the-code', 'https://app.example/auth/callback', options(fetch));
    assert.deepEqual(user, { github_id: 583231, login: 'octocat' });

    assert.equal(calls[0].url, 'https://github.com/login/oauth/access_token');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
        client_id: 'cid',
        client_secret: SECRET,
        code: 'the-code',
        redirect_uri: 'https://app.example/auth/callback'
    });
    assert.equal(calls[1].url, 'https://api.github.com/user');
    assert.equal((calls[1].init.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`);
});

async function fails(responses: Response[], pattern: RegExp) {
    const { fetch } = fake_fetch(responses);
    await assert.rejects(github_user('the-code', 'https://app.example/cb', options(fetch)), (e: Error) => {
        assert.ok(e instanceof GitHubError);
        assert.match(e.message, pattern);
        for (const secret of [SECRET, TOKEN, 'the-code']) assert.ok(!e.message.includes(secret));
        return true;
    });
}

test('a refused code is an error without the secret or the code', async () => {
    await fails([json({ error: 'bad_verification_code' })], /bad_verification_code/);
    await fails([json({ message: 'oops' }, 500)], /HTTP 500/);
});

test('a failed user lookup is an error without the token', async () => {
    await fails([json({ access_token: TOKEN }), json({ message: 'Bad credentials' }, 401)], /HTTP 401/);
    await fails([json({ access_token: TOKEN }), json({ login: 'octocat' })], /no id or login/);
});
