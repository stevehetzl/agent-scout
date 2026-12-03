import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import {
    bearer_token,
    can_use_managed,
    chosen_runner,
    claim_count,
    count_request,
    hash_runner_token,
    is_stale_claim,
    list_runner,
    looks_like_runner_token,
    new_runner_token,
    parse_result_body,
    RATE_LIMIT,
    runner_outcome,
    STALE_CLAIM_MS,
    token_name
} from '../lib/runner.ts';
import {
    ALLOWED_TOOLS,
    child_env,
    claude_args,
    docket_api,
    max_per_day,
    run_claude,
    run_once,
    run_outcome
} from '../runner/docket-runner.mjs';

// Pure runner logic and the runner script, with `claude` and `fetch` mocked: no live calls.

test('only logins in DOCKET_MANAGED_LOGINS may use managed; empty means nobody', () => {
    assert.equal(can_use_managed('stevehetzl', 'stevehetzl'), true);
    assert.equal(can_use_managed('SteveHetzl', 'octocat, stevehetzl'), true);
    assert.equal(can_use_managed('octocat', 'stevehetzl'), false);
    assert.equal(can_use_managed('octocat', ''), false);
    assert.equal(can_use_managed('octocat', undefined), false);
    assert.equal(can_use_managed('', ''), false);
});

test("a non-owner can't choose managed; they get local", () => {
    assert.deepEqual(chosen_runner('local', 'bob', 'alice'), { ok: true, value: 'local' });
    assert.deepEqual(chosen_runner(undefined, 'bob', 'alice'), { ok: true, value: 'local' });
    assert.deepEqual(chosen_runner('', 'bob', 'alice'), { ok: true, value: 'local' });
    assert.equal(chosen_runner('managed', 'bob', 'alice').ok, false);
    assert.equal(chosen_runner('managed', 'bob', undefined).ok, false);
    assert.equal(chosen_runner('other', 'bob', 'alice').ok, false);
    // The owner chooses, managed by default
    assert.deepEqual(chosen_runner('managed', 'alice', 'alice'), { ok: true, value: 'managed' });
    assert.deepEqual(chosen_runner('', 'alice', 'alice'), { ok: true, value: 'managed' });
    assert.deepEqual(chosen_runner('local', 'alice', 'alice'), { ok: true, value: 'local' });
});

test('a stored runner is local only when it says so', () => {
    assert.equal(list_runner('local'), 'local');
    assert.equal(list_runner('managed'), 'managed');
    assert.equal(list_runner(''), 'managed');
    assert.equal(list_runner(undefined), 'managed');
});

test('runner tokens are random, shaped, and stored as a hash', () => {
    const a = new_runner_token();
    const b = new_runner_token();
    assert.notEqual(a, b);
    assert.ok(looks_like_runner_token(a));
    assert.equal(looks_like_runner_token('dkr_short'), false);
    assert.equal(looks_like_runner_token(a + 'x'), false);
    assert.match(hash_runner_token(a), /^[0-9a-f]{64}$/);
    assert.notEqual(hash_runner_token(a), hash_runner_token(b));
    assert.equal(bearer_token(`Bearer ${a}`), a);
    assert.equal(bearer_token(`bearer ${a}`), a);
    assert.equal(bearer_token(a), null);
    assert.equal(bearer_token(null), null);
    assert.equal(token_name('  Mac mini ').ok, true);
    assert.equal(token_name('').ok, false);
    assert.equal(token_name('x'.repeat(61)).ok, false);
});

test('claim sizes, stale claims and result bodies', () => {
    assert.equal(claim_count({}), 1);
    assert.equal(claim_count({ n: 2 }), 2);
    assert.equal(claim_count({ n: 99 }), 3);
    assert.equal(claim_count({ n: 0 }), 1);
    assert.equal(claim_count({ n: '3' }), 1);
    assert.equal(claim_count(null), 1);
    const now = Date.parse('2026-12-03T12:00:00Z');
    assert.equal(is_stale_claim(new Date(now - STALE_CLAIM_MS + 1).toISOString(), now), false);
    assert.equal(is_stale_claim(new Date(now - STALE_CLAIM_MS - 1).toISOString(), now), true);
    assert.equal(is_stale_claim('', now), true);
    assert.deepEqual(parse_result_body({ item_id: 'a', text: 't' }), { ok: true, value: { item_id: 'a', text: 't' } });
    assert.deepEqual(parse_result_body({ item_id: 'a', error: 'e' }), { ok: true, value: { item_id: 'a', error: 'e' } });
    assert.equal(parse_result_body({ item_id: 'a' }).ok, false);
    assert.equal(parse_result_body({ item_id: 'a', text: 't', error: 'e' }).ok, false);
    assert.equal(parse_result_body({ text: 't' }).ok, false);
    assert.equal(parse_result_body([]).ok, false);
    assert.equal(runner_outcome({ item_id: 'a', text: 'nothing' }).kind, 'failed');
    const long = runner_outcome({ item_id: 'a', error: 'x'.repeat(5000) });
    assert.ok(long.kind === 'failed' && long.reason.length < 600);
});

test('the rate limit counts requests per minute', () => {
    const now = Date.parse('2026-12-03T12:00:00Z');
    let state = { window_at: '', count: 0 };
    for (let i = 0; i < RATE_LIMIT; i++) {
        const r = count_request(state, now + i);
        assert.equal(r.allowed, true);
        state = r.next;
    }
    assert.equal(count_request(state, now + 1000).allowed, false);
    assert.deepEqual(count_request(state, now + 60_000), {
        allowed: true,
        next: { window_at: new Date(now + 60_000).toISOString(), count: 1 }
    });
});

// The runner script

test('Claude Code runs with only web search and web fetch, and nothing from the machine', () => {
    const args = claude_args('SYSTEM');
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.equal(args[0], '-p');
    assert.deepEqual(ALLOWED_TOOLS, ['WebSearch', 'WebFetch']);
    assert.equal(value('--tools'), 'WebSearch,WebFetch');
    assert.equal(value('--allowedTools'), 'WebSearch,WebFetch');
    assert.equal(value('--permission-mode'), 'dontAsk');
    assert.equal(value('--output-format'), 'json');
    assert.equal(value('--system-prompt'), 'SYSTEM');
    assert.equal(value('--mcp-config'), '{"mcpServers":{}}');
    assert.ok(Number(value('--max-turns')) > 0);
    for (const flag of ['--strict-mcp-config', '--restricted', '--safe-mode', '--disable-slash-commands', '--no-session-persistence']) {
        assert.ok(args.includes(flag), flag);
    }
    // Nothing that loosens it
    for (const flag of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--add-dir', '--plugin-dir', '--settings', '--agents']) {
        assert.ok(!args.includes(flag), flag);
    }
    assert.ok(!args.some(a => /Bash|Read|Write|Edit|mcp__/.test(a) && a !== 'SYSTEM'));
});

test("the run's environment has no runner token and no API key, and no CLAUDE.md", () => {
    const env = child_env({
        PATH: '/bin',
        HOME: '/home/r',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
        DOCKET_RUNNER_TOKEN: 'dkr_secret',
        DOCKET_URL: 'https://x',
        ANTHROPIC_API_KEY: 'sk-ant',
        ANTHROPIC_AUTH_TOKEN: 'tok'
    });
    assert.deepEqual(env, {
        PATH: '/bin',
        HOME: '/home/r',
        CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1'
    });
});

/** A fake `spawn`: records the call, checks the directory, and answers like `claude -p`. */
function fake_spawn(answer: { stdout?: string; code?: number; hang?: boolean }) {
    const calls: { cmd: string; args: string[]; cwd: string; env: Record<string, string>; files: string[]; stdin: string }[] = [];
    const spawn = (cmd: string, args: string[], options: { cwd: string; env: Record<string, string> }) => {
        const call = { cmd, args, cwd: options.cwd, env: options.env, files: readdirSync(options.cwd), stdin: '' };
        calls.push(call);
        const child = new EventEmitter() as EventEmitter & {
            stdout: PassThrough;
            stderr: PassThrough;
            stdin: Writable;
            kill: (signal: string) => void;
            killed: string[];
        };
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = [];
        child.kill = signal => {
            child.killed.push(signal);
            setImmediate(() => child.emit('close', null));
        };
        child.stdin = new Writable({
            write(chunk, _enc, cb) {
                call.stdin += String(chunk);
                cb();
            },
            final(cb) {
                cb();
                if (!answer.hang) {
                    setImmediate(() => {
                        child.stdout.end(answer.stdout ?? '');
                        child.stderr.end('/home/someone/secret-path');
                        setImmediate(() => child.emit('close', answer.code ?? 0));
                    });
                }
            }
        });
        return child;
    };
    return { spawn, calls };
}

test('a run happens in a new empty directory, removed afterwards, with the prompt on stdin', async () => {
    const { spawn, calls } = fake_spawn({
        stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'THE TEXT' })
    });
    const out = await run_claude({
        prompt: 'PROMPT',
        system_prompt: 'SYSTEM',
        spawn: spawn as never,
        env: { PATH: '/bin', DOCKET_RUNNER_TOKEN: 'dkr_secret' } as unknown as NodeJS.ProcessEnv
    });
    assert.deepEqual(out, { text: 'THE TEXT' });
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.cmd, 'claude');
    assert.deepEqual(call.args, claude_args('SYSTEM'));
    assert.deepEqual(call.files, [], 'the directory was empty');
    assert.ok(call.cwd.startsWith(tmpdir()));
    assert.equal(existsSync(call.cwd), false, 'the directory was removed');
    assert.equal(call.stdin, 'PROMPT');
    assert.ok(!call.args.includes('PROMPT'));
    assert.equal(call.env.DOCKET_RUNNER_TOKEN, undefined);
});

test('a run that fails, stops early or takes too long is an error, never its output', async () => {
    const stopped = fake_spawn({ stdout: JSON.stringify({ subtype: 'error_max_turns', is_error: true }), code: 1 });
    assert.deepEqual(await run_claude({ prompt: 'p', system_prompt: 's', spawn: stopped.spawn as never }), {
        error: 'Claude Code stopped (error_max_turns)'
    });
    const garbage = fake_spawn({ stdout: 'not json', code: 2 });
    assert.match(
        (await run_claude({ prompt: 'p', system_prompt: 's', spawn: garbage.spawn as never })).error,
        /without a JSON result \(exit code 2\)/
    );
    const hang = fake_spawn({ hang: true });
    const out = await run_claude({ prompt: 'p', system_prompt: 's', spawn: hang.spawn as never, timeout_ms: 20 });
    assert.match(out.error, /took longer than/);
    assert.equal(existsSync(hang.calls[0].cwd), false);
    assert.deepEqual(run_outcome('[{"type":"system"},{"type":"result","subtype":"success","result":"T"}]', 0, false), { text: 'T' });
});

/** A fake server for the runner: records requests, answers from a script. */
function fake_server(claims: { status: number; body: unknown; retry_after?: string }[]) {
    const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const results: unknown[] = [];
    const fetch = async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        requests.push({ url, headers: init.headers as Record<string, string>, body });
        if (url.endsWith('/api/runner/claim')) {
            const next = claims.shift() ?? { status: 200, body: { items: [] } };
            return new Response(JSON.stringify(next.body), {
                status: next.status,
                headers: next.retry_after ? { 'retry-after': next.retry_after } : {}
            });
        }
        results.push(body);
        return Response.json({ status: 'done' });
    };
    return { fetch: fetch as typeof globalThis.fetch, requests, results };
}

const ITEM = { item_id: 'I1', input: 'Acme', brief: 'b', fields: [], prompt: 'PROMPT' };

test('the runner claims one item at a time and sends back only the result', async () => {
    const server = fake_server([{ status: 200, body: { items: [ITEM], system_prompt: 'SYSTEM' } }]);
    const api = docket_api({ url: 'https://docket.test/', token: 'dkr_secret', fetch: server.fetch });
    const seen: unknown[] = [];
    const logs: string[] = [];
    const step = await run_once({
        api,
        research: async (args: unknown) => {
            seen.push(args);
            return { text: 'RESULT' };
        },
        sleep: async () => {},
        log: (line: string) => logs.push(line)
    });
    assert.deepEqual(step, { kind: 'done' });
    assert.deepEqual(seen, [{ prompt: 'PROMPT', system_prompt: 'SYSTEM' }]);
    assert.deepEqual(server.requests.map(r => r.url), [
        'https://docket.test/api/runner/claim',
        'https://docket.test/api/runner/result'
    ]);
    assert.deepEqual(server.requests[0].body, { n: 1 });
    assert.deepEqual(server.results, [{ item_id: 'I1', text: 'RESULT' }]);
    assert.equal(server.requests[1].headers.authorization, 'Bearer dkr_secret');
    // The token is never logged
    assert.ok(!logs.join('\n').includes('dkr_secret'));

    assert.deepEqual(await run_once({ api, research: async () => assert.fail('nothing to do'), sleep: async () => {}, log: () => {} }), {
        kind: 'idle'
    });
});

test('the runner sends an error for a failed run, waits on 429 and stops on a refused token', async () => {
    const server = fake_server([
        { status: 200, body: { items: [ITEM], system_prompt: 'S' } },
        { status: 429, body: {}, retry_after: '7' },
        { status: 401, body: {} }
    ]);
    const api = docket_api({ url: 'https://docket.test', token: 'dkr_secret', fetch: server.fetch });
    const opts = { api, research: async () => ({ error: 'Claude Code stopped (error_max_turns)' }), sleep: async () => {}, log: () => {} };
    assert.deepEqual(await run_once(opts), { kind: 'done' });
    assert.deepEqual(server.results, [{ item_id: 'I1', error: 'Claude Code stopped (error_max_turns)' }]);
    assert.deepEqual(await run_once(opts), { kind: 'wait', ms: 7000 });
    await assert.rejects(run_once(opts), /refused the runner token/);
});

test('the daily cap is a whole number, 50 by default', () => {
    assert.equal(max_per_day(undefined), 50);
    assert.equal(max_per_day(''), 50);
    assert.equal(max_per_day('5'), 5);
    assert.throws(() => max_per_day('0'));
    assert.throws(() => max_per_day('2.5'));
});
