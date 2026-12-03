#!/usr/bin/env node
// Docket runner: researches the items of your own `local` lists on this machine, with headless
// Claude Code signed in to your own Claude subscription. Plain Node 22, no npm packages:
//
//     DOCKET_URL=https://your-docket.example DOCKET_RUNNER_TOKEN=dkr_... node docket-runner.mjs
//
// It asks the server for one queued item at a time (POST /api/runner/claim), researches it with
// `claude -p` locked down to web search and web fetch only, and sends back the model's final text
// (POST /api/runner/result). The server, not the runner, picks the items: only ever those of the
// lists of the user the token belongs to. The prompt and the system prompt come from the server
// (the same ones the managed agent uses), and nothing but the result is ever sent back.
//
// Item text and web pages are untrusted and may try prompt injection, and this runs on a real
// machine, so every run of Claude Code (see claude_args):
//   - has only the WebSearch and WebFetch tools: no shell, no file tools, no MCP servers;
//   - loads no settings, hooks, plugins, skills, slash commands or CLAUDE.md from the machine;
//   - runs in a new, empty temporary directory, removed afterwards;
//   - has a turn limit and a time limit, and never gets the runner token or an API key.
// Run it as a separate user with no access to your files (see the README).
//
// Settings (environment variables):
//   DOCKET_URL                 the Docket app, e.g. https://docket.example.com
//   DOCKET_RUNNER_TOKEN        a runner token from the app's Settings page (never logged)
//   DOCKET_RUNNER_MAX_PER_DAY  items researched per day at most (default 50)
//   DOCKET_RUNNER_STATE        where the day's count is kept (default ~/.docket-runner.json)
//   CLAUDE_CODE_OAUTH_TOKEN    from `claude setup-token` (or sign in with `claude` once)
//   CLAUDE_BIN                 the claude command (default `claude`)

import { spawn as node_spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** How long to wait between claims while there's nothing to do, at first. */
export const POLL_MS = 30_000;
/** The longest wait between claims when idle (it doubles from POLL_MS up to this). */
export const MAX_IDLE_MS = 5 * 60_000;
/** The longest one item's research may take; the server puts a claim back after 30 minutes. */
export const RUN_TIMEOUT_MS = 20 * 60_000;
/** The most agentic turns one item's research may take. */
export const MAX_TURNS = 40;
export const DEFAULT_MAX_PER_DAY = 50;
/** The only tools a run has. */
export const ALLOWED_TOOLS = ['WebSearch', 'WebFetch'];
/** The longest error reason sent to the server. */
const MAX_ERROR = 300;

/**
 * The arguments of one `claude` run. The prompt goes on stdin (not in the arguments, where other
 * users of the machine could see it in `ps`). What each flag does:
 *   -p, --output-format json        headless (print) mode; one JSON result object on stdout
 *   --system-prompt                 replaces Claude Code's default system prompt with the research one
 *   --tools WebSearch,WebFetch      the only built-in tools available: no Bash, Read, Write, Edit…
 *   --allowedTools WebSearch,WebFetch  those two run without asking
 *   --permission-mode dontAsk       anything not allowed above is denied, never prompted for
 *   --strict-mcp-config --mcp-config {"mcpServers":{}}  no MCP servers, from anywhere
 *   --restricted                    ignores the user, project and local settings files (so their
 *                                   hooks, permissions and plugins) and removes code-running tools
 *   --safe-mode                     no CLAUDE.md, skills, plugins, hooks, MCP servers, custom
 *                                   commands or agents
 *   --disable-slash-commands        no skills or commands
 *   --no-session-persistence        nothing saved to disk to resume
 *   --max-turns                     the turn limit
 */
export function claude_args(system_prompt, max_turns = MAX_TURNS) {
    return [
        '-p',
        '--output-format',
        'json',
        '--system-prompt',
        system_prompt,
        '--tools',
        ALLOWED_TOOLS.join(','),
        '--allowedTools',
        ALLOWED_TOOLS.join(','),
        '--permission-mode',
        'dontAsk',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{}}',
        '--restricted',
        '--safe-mode',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--max-turns',
        String(max_turns)
    ];
}

/**
 * The environment of a `claude` run: this one's, without the runner's own settings (so never the
 * runner token) or an Anthropic API key (so the run uses the subscription, never billing a key),
 * and with CLAUDE.md and auto memory turned off.
 */
export function child_env(env) {
    const out = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) continue;
        if (key.startsWith('DOCKET_')) continue;
        if (key === 'ANTHROPIC_API_KEY' || key === 'ANTHROPIC_AUTH_TOKEN') continue;
        out[key] = value;
    }
    out.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
    out.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    return out;
}

/**
 * What a run came to, from its stdout (the JSON result) and exit code: `{ text }` with the model's
 * final text, or `{ error }` with a short reason (never the output itself).
 */
export function run_outcome(stdout, code, timed_out) {
    if (timed_out) return { error: `the research took longer than ${RUN_TIMEOUT_MS / 60_000} minutes` };
    let result;
    try {
        result = JSON.parse(stdout);
    } catch {
        return { error: `Claude Code ended without a JSON result (exit code ${code})` };
    }
    if (result && typeof result === 'object' && Array.isArray(result)) {
        // Some versions print the whole conversation: the result is its last message
        result = result.findLast(m => m && m.type === 'result');
    }
    if (!result || typeof result !== 'object') return { error: 'Claude Code gave no result' };
    if (result.subtype === 'success' && !result.is_error && typeof result.result === 'string') {
        return { text: result.result };
    }
    const why = typeof result.subtype === 'string' ? result.subtype : `exit code ${code}`;
    return { error: `Claude Code stopped (${why})`.slice(0, MAX_ERROR) };
}

/**
 * Researches one item with `claude -p` in a new empty temporary directory, removed afterwards,
 * with a time limit. `spawn` is injectable so tests never run Claude Code.
 */
export async function run_claude({
    prompt,
    system_prompt,
    spawn = node_spawn,
    env = process.env,
    claude = env.CLAUDE_BIN || 'claude',
    timeout_ms = RUN_TIMEOUT_MS
}) {
    const dir = await mkdtemp(join(tmpdir(), 'docket-run-'));
    try {
        return await new Promise(resolve => {
            let stdout = '';
            let timed_out = false;
            let done = false;
            const child = spawn(claude, claude_args(system_prompt), {
                cwd: dir,
                env: child_env(env),
                stdio: ['pipe', 'pipe', 'pipe']
            });
            const finish = value => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(value);
            };
            const timer = setTimeout(() => {
                timed_out = true;
                child.kill('SIGTERM');
                setTimeout(() => child.kill('SIGKILL'), 10_000).unref?.();
            }, timeout_ms);
            child.stdout.setEncoding?.('utf8');
            child.stdout.on('data', chunk => (stdout += chunk));
            // stderr is drained but never sent anywhere: it can hold paths of this machine
            child.stderr.on('data', () => {});
            child.on('error', e => finish({ error: `Claude Code could not be started (${e.code ?? 'error'})` }));
            child.on('close', code => finish(run_outcome(stdout, code, timed_out)));
            child.stdin.on('error', () => {});
            child.stdin.end(prompt);
        });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** DOCKET_RUNNER_MAX_PER_DAY as a whole number of at least 1 (the default when unset). */
export function max_per_day(value) {
    const text = (value ?? '').trim();
    if (!text) return DEFAULT_MAX_PER_DAY;
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1) throw new Error('DOCKET_RUNNER_MAX_PER_DAY must be a whole number of at least 1');
    return n;
}

/** Today's date on this machine, YYYY-MM-DD: the per-day cap's day. */
export function today(now = new Date()) {
    const pad = n => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The day's count, kept in a file so restarting the runner doesn't reset the cap. */
export function day_counter(path) {
    return {
        async get(day) {
            try {
                const saved = JSON.parse(await readFile(path, 'utf8'));
                return saved && saved.day === day && Number.isInteger(saved.count) ? saved.count : 0;
            } catch {
                return 0;
            }
        },
        async set(day, count) {
            await writeFile(path, JSON.stringify({ day, count }), { mode: 0o600 });
        }
    };
}

/** A small client of the runner API. The token only ever goes in the Authorization header. */
export function docket_api({ url, token, fetch = globalThis.fetch }) {
    const base = url.replace(/\/+$/, '');
    async function post(path, body) {
        const res = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        let json = {};
        try {
            json = await res.json();
        } catch {
            // An answer that isn't JSON: the status says enough
        }
        return { status: res.status, body: json, retry_after: Number(res.headers.get('retry-after')) || 0 };
    }
    return {
        claim: () => post('/api/runner/claim', { n: 1 }),
        result: body => post('/api/runner/result', body)
    };
}

class Refused extends Error {}

/**
 * Sends one item's result, trying again (it's safe: the server saves a result once) on a network
 * error, a 429 or a 5xx.
 */
async function send_result(api, body, sleep, log) {
    for (let attempt = 1; ; attempt++) {
        let res;
        try {
            res = await api.result(body);
        } catch (e) {
            res = { status: 0, body: {}, retry_after: 0, error: e };
        }
        if (res.status === 401) throw new Refused('the server refused the runner token (revoked?)');
        if (res.status >= 200 && res.status < 300) return res.body.status ?? 'saved';
        if (res.status && res.status < 500 && res.status !== 429) {
            log(`item ${body.item_id}: the server did not take the result (HTTP ${res.status})`);
            return 'refused';
        }
        if (attempt >= 5) {
            log(`item ${body.item_id}: could not send the result; the server will queue it again`);
            return 'unsent';
        }
        await sleep(res.retry_after * 1000 || 5000 * attempt);
    }
}

/**
 * Claims one item and researches it. Returns what happened: `idle` (nothing queued), `done` (one
 * item handled), or `wait` with how long to wait (a 429 or the server not answering).
 */
export async function run_once({ api, research = run_claude, sleep, log = console.log }) {
    let res;
    try {
        res = await api.claim();
    } catch {
        log('could not reach the server');
        return { kind: 'wait', ms: POLL_MS };
    }
    if (res.status === 401) throw new Refused('the server refused the runner token (revoked?)');
    if (res.status === 429) return { kind: 'wait', ms: (res.retry_after || 60) * 1000 };
    if (res.status !== 200) {
        log(`claim failed (HTTP ${res.status})`);
        return { kind: 'wait', ms: POLL_MS };
    }
    const [item] = Array.isArray(res.body.items) ? res.body.items : [];
    if (!item) return { kind: 'idle' };
    if (typeof item.item_id !== 'string' || typeof item.prompt !== 'string' || typeof res.body.system_prompt !== 'string') {
        log('the server sent an item the runner cannot read');
        return { kind: 'wait', ms: POLL_MS };
    }
    log(`item ${item.item_id}: researching`);
    let outcome;
    try {
        outcome = await research({ prompt: item.prompt, system_prompt: res.body.system_prompt });
    } catch (e) {
        outcome = { error: `the runner failed (${e instanceof Error ? e.message : 'error'})`.slice(0, MAX_ERROR) };
    }
    const body = 'text' in outcome ? { item_id: item.item_id, text: outcome.text } : { item_id: item.item_id, error: outcome.error };
    const saved = await send_result(api, body, sleep, log);
    log(`item ${item.item_id}: ${saved}${'error' in outcome ? ` (${outcome.error})` : ''}`);
    return { kind: 'done' };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The loop: one item at a time, waiting longer while idle, within the per-day cap. */
export async function main({ env = process.env, fetch = globalThis.fetch, log = console.log } = {}) {
    const url = (env.DOCKET_URL ?? '').trim();
    const token = (env.DOCKET_RUNNER_TOKEN ?? '').trim();
    if (!url || !token) throw new Error('Set DOCKET_URL and DOCKET_RUNNER_TOKEN');
    if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) {
        throw new Error('DOCKET_URL must be https:// (http:// only for localhost)');
    }
    const cap = max_per_day(env.DOCKET_RUNNER_MAX_PER_DAY);
    const counter = day_counter(env.DOCKET_RUNNER_STATE || join(homedir(), '.docket-runner.json'));
    const api = docket_api({ url, token, fetch });
    log(`docket runner: polling ${url}, at most ${cap} items a day`);
    let idle_ms = POLL_MS;
    for (;;) {
        const day = today();
        if ((await counter.get(day)) >= cap) {
            log(`reached ${cap} items today; waiting for tomorrow`);
            while (today() === day) await wait(10 * 60_000);
            continue;
        }
        const step = await run_once({ api, sleep: wait, log });
        if (step.kind === 'done') {
            await counter.set(day, (await counter.get(day)) + 1);
            idle_ms = POLL_MS;
        } else if (step.kind === 'idle') {
            await wait(idle_ms);
            idle_ms = Math.min(idle_ms * 2, MAX_IDLE_MS);
        } else {
            await wait(step.ms);
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(e => {
        console.error(`docket runner: ${e instanceof Error ? e.message : e}`);
        process.exit(1);
    });
}
