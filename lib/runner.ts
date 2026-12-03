// Researching on a person's own machine (a runner, runner/docket-runner.mjs) instead of on Claude
// Managed Agents: who may use which, the runner tokens, and the runner API's request bodies, as
// pure functions (no network, no keys). lib/runner-api.ts does the calls.
//
// The rule: one person's key or subscription never researches another person's items. The app's
// Anthropic key (Managed Agents) researches only the lists of the logins in
// DOCKET_MANAGED_LOGINS; everyone else's lists are `local`, researched by their own runner, and a
// runner only ever gets items of the lists of the user its token belongs to.

import { createHash, randomBytes } from 'node:crypto';
import { allowed_logins, is_allowed } from './auth.ts';
import { parseResearchResult } from './findings.ts';
import type { Outcome } from './research-session.ts';
import { MAX_TOKEN_NAME, MAX_TOKENS_PER_USER } from './runner-limits.ts';

/** How a list's items are researched: on Managed Agents with the app's key, or by a runner. */
export const LIST_RUNNERS = ['managed', 'local'] as const;
export type ListRunner = (typeof LIST_RUNNERS)[number];

/**
 * A stored `runner` as one of LIST_RUNNERS. Empty is `managed`: lists made before runners existed
 * were all researched on Managed Agents (start_next_batch still checks the owner may use it).
 */
export function list_runner(value: unknown): ListRunner {
    return value === 'local' ? 'local' : 'managed';
}

/** Whether a GitHub login may have its lists researched with the app's key (DOCKET_MANAGED_LOGINS). */
export function can_use_managed(login: string, managed_logins: string | undefined): boolean {
    return is_allowed(login, allowed_logins(managed_logins));
}

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/**
 * The runner a new list gets from the form's choice. Someone not in DOCKET_MANAGED_LOGINS only
 * ever gets `local` (asking for `managed` is an error, not quietly changed); someone in it gets
 * what they chose, `managed` when they chose nothing.
 */
export function chosen_runner(
    choice: unknown,
    login: string,
    managed_logins: string | undefined
): Checked<ListRunner> {
    const managed = can_use_managed(login, managed_logins);
    if (choice === 'local') return { ok: true, value: 'local' };
    if (choice === 'managed' || choice === undefined || choice === null || choice === '') {
        if (managed) return { ok: true, value: 'managed' };
        if (choice === 'managed') {
            return {
                ok: false,
                errors: ["Only the owner's lists can be researched with the app's key: use your own runner."]
            };
        }
        return { ok: true, value: 'local' };
    }
    return { ok: false, errors: ['Choose how the list is researched.'] };
}

// Runner tokens: `dkr_` and 32 random bytes (base64url). Only a SHA-256 hash is stored, so the
// table never holds a usable token; the token itself is shown once, when it's made.

export const RUNNER_TOKEN_PREFIX = 'dkr_';
export { MAX_TOKEN_NAME, MAX_TOKENS_PER_USER };

export function new_runner_token(): string {
    return RUNNER_TOKEN_PREFIX + randomBytes(32).toString('base64url');
}

export function hash_runner_token(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

/** Whether a string has the shape of a runner token (checked before any database read). */
export function looks_like_runner_token(token: string): boolean {
    return /^dkr_[A-Za-z0-9_-]{43}$/.test(token);
}

/** The token in an `Authorization: Bearer <token>` header; null when there is none. */
export function bearer_token(header: string | null | undefined): string | null {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
    return match ? match[1] : null;
}

/** A token's name from the settings form, checked. */
export function token_name(value: unknown): Checked<string> {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) return { ok: false, errors: ['Give the token a name (e.g. the machine it runs on).'] };
    if (name.length > MAX_TOKEN_NAME) {
        return { ok: false, errors: [`The name is longer than ${MAX_TOKEN_NAME} characters.`] };
    }
    return { ok: true, value: name };
}

// The runner API

/** Items one claim takes at most. */
export const MAX_CLAIM = 3;
/** How long a claimed item may stay `researching` without a result before it's `queued` again. */
export const STALE_CLAIM_MS = 30 * 60 * 1000;
/** Requests (claim and result together) one token may make per RATE_WINDOW_MS. */
export const RATE_LIMIT = 30;
export const RATE_WINDOW_MS = 60 * 1000;
/** The largest request body read, in bytes; past it → 413. */
export const MAX_RUNNER_BODY_BYTES = 256 * 1024;
/** Characters of a runner's error kept on the item. */
export const MAX_RUNNER_ERROR = 500;
/** What a runner's item `session_id` holds while it's claimed: the prefix and a random claim id. */
export const RUNNER_CLAIM_PREFIX = 'runner:';

/** How many items a claim asks for: `n` from the body, 1 to MAX_CLAIM, 1 when it isn't a number. */
export function claim_count(body: unknown): number {
    const n = (body as { n?: unknown } | null)?.n;
    if (typeof n !== 'number' || !Number.isFinite(n)) return 1;
    return Math.max(1, Math.min(MAX_CLAIM, Math.floor(n)));
}

/** Whether an item claimed at `claimed_at` (ISO) has gone without a result for too long. */
export function is_stale_claim(claimed_at: string, now: number): boolean {
    const at = Date.parse(claimed_at);
    // A claim with no readable time can't be timed: it's stale, or the item would never come back
    return !Number.isFinite(at) || now - at > STALE_CLAIM_MS;
}

export type RunnerResult = { item_id: string; text: string } | { item_id: string; error: string };

/** A `POST /api/runner/result` body: `{ item_id, text }` or `{ item_id, error }`, checked. */
export function parse_result_body(body: unknown): Checked<RunnerResult> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, errors: ['The body must be a JSON object.'] };
    }
    const { item_id, text, error } = body as Record<string, unknown>;
    if (typeof item_id !== 'string' || !item_id) return { ok: false, errors: ['"item_id" is missing.'] };
    const has_text = typeof text === 'string';
    const has_error = typeof error === 'string';
    if (has_text === has_error) {
        return { ok: false, errors: ['Send exactly one of "text" (the result) or "error".'] };
    }
    return {
        ok: true,
        value: has_text ? { item_id, text: text as string } : { item_id, error: error as string }
    };
}

/**
 * What a runner's result comes to, in the same form as a managed session's outcome, so both are
 * saved by the same code: the model's final text parsed with lib/findings.ts, or the runner's
 * error. A runner reports no cost (it runs on the person's own subscription).
 */
export function runner_outcome(result: RunnerResult): Exclude<Outcome, { kind: 'pending' }> {
    if ('error' in result) {
        const why = result.error.trim().slice(0, MAX_RUNNER_ERROR) || 'no reason given';
        return { kind: 'failed', reason: `The runner could not research this item: ${why}`, cost_usd: null };
    }
    const parsed = parseResearchResult(result.text);
    if (!parsed.ok) {
        const reason = `The agent's result could not be read (${parsed.error})`;
        return { kind: 'failed', reason, cost_usd: null };
    }
    return { kind: 'done', result: parsed.value, cost_usd: null };
}

/** A token's request count in its current window. */
export type RateState = { window_at: string; count: number };

/**
 * Counts one request against a token's rate state at `now` (ms): a window older than
 * RATE_WINDOW_MS starts again. Returns whether the request is allowed and the state to save.
 */
export function count_request(state: RateState, now: number): { allowed: boolean; next: RateState } {
    const start = Date.parse(state.window_at);
    if (!Number.isFinite(start) || start > now || now - start >= RATE_WINDOW_MS) {
        return { allowed: true, next: { window_at: new Date(now).toISOString(), count: 1 } };
    }
    const count = state.count + 1;
    return { allowed: count <= RATE_LIMIT, next: { window_at: state.window_at, count } };
}
