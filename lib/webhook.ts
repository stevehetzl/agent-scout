// A list's webhook URL, the pure parts: the token, reading it from a request, the body and its
// limits, and the URL and curl example the list page shows. No network; lib/list-webhook.ts
// handles a request with the database.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Checked } from './lists.ts';
import {
    HOUR_MS,
    MAX_BODY_BYTES,
    MAX_IDEMPOTENCY_KEY,
    MAX_INPUT,
    MAX_ITEMS_PER_HOUR,
    MAX_ITEMS_PER_REQUEST
} from './webhook-limits.ts';

export * from './webhook-limits.ts';

const TOKEN_BYTES = 32;
/** 32 bytes as base64url, unpadded. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A new random token for a list's webhook URL: 32 bytes, URL-safe. */
export function new_webhook_token(): string {
    return randomBytes(TOKEN_BYTES).toString('base64url');
}

/** Whether a value has the shape of a token (so a malformed one is refused before a lookup). */
export function is_token_shaped(value: string): boolean {
    return TOKEN_PATTERN.test(value);
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Whether the token sent matches the list's, in constant time (both are hashed first, so even
 * their lengths don't change the time). A list without a token matches nothing.
 */
export function token_matches(sent: string, expected: string): boolean {
    if (!sent || !expected) return false;
    return timingSafeEqual(digest(sent), digest(expected));
}

/** The token a request sent: `Authorization: Bearer <token>`, else the `token` query parameter. */
export function token_from(headers: Headers, url: URL): string {
    const auth = headers.get('authorization') ?? '';
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (bearer) return bearer[1];
    return url.searchParams.get('token') ?? '';
}

/**
 * The request's Idempotency-Key: null when it sent none, else the key checked (1–255 visible
 * ASCII characters).
 */
export function idempotency_key(headers: Headers): Checked<string> | null {
    const key = headers.get('idempotency-key');
    if (key === null) return null;
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > MAX_IDEMPOTENCY_KEY || !/^[\x21-\x7e]+$/.test(trimmed)) {
        return {
            ok: false,
            errors: [`Idempotency-Key must be 1 to ${MAX_IDEMPOTENCY_KEY} visible ASCII characters.`]
        };
    }
    return { ok: true, value: trimmed };
}

export type BodyRead = { ok: true; text: string } | { ok: false; too_large: true };

/**
 * The request body as text, reading at most `max` bytes: a body past it (by its Content-Length or
 * by what actually arrives) is refused without reading the rest.
 */
export async function read_body(request: Request, max = MAX_BODY_BYTES): Promise<BodyRead> {
    const length = Number(request.headers.get('content-length'));
    if (Number.isFinite(length) && length > max) return { ok: false, too_large: true };
    if (!request.body) return { ok: true, text: '' };
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
            await reader.cancel().catch(() => {});
            return { ok: false, too_large: true };
        }
        chunks.push(value);
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * The items in a webhook body: JSON `{ "input": "..." }` for one, or `{ "items": ["...", ...] }`
 * for up to 50. Each input is trimmed and must be 1–2000 characters.
 */
export function parse_webhook_body(text: string): Checked<string[]> {
    const usage = 'Send JSON: { "input": "..." } or { "items": ["...", ...] }.';
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return { ok: false, errors: [`The body is not JSON. ${usage}`] };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, errors: [usage] };
    }
    const { input, items } = body as Record<string, unknown>;
    if (input !== undefined && items !== undefined) {
        return { ok: false, errors: [`Send "input" or "items", not both. ${usage}`] };
    }
    let raw: unknown[];
    if (input !== undefined) raw = [input];
    else if (Array.isArray(items)) raw = items;
    else return { ok: false, errors: [usage] };
    if (!raw.length) return { ok: false, errors: ['"items" is empty: send at least one.'] };
    if (raw.length > MAX_ITEMS_PER_REQUEST) {
        return {
            ok: false,
            errors: [`At most ${MAX_ITEMS_PER_REQUEST} items at once (that was ${raw.length}).`]
        };
    }
    const errors: string[] = [];
    const inputs: string[] = [];
    raw.forEach((value, i) => {
        const which = input !== undefined ? '"input"' : `Item ${i + 1}`;
        if (typeof value !== 'string') {
            errors.push(`${which} is not a string.`);
            return;
        }
        const trimmed = value.trim();
        if (!trimmed) errors.push(`${which} is empty.`);
        else if (trimmed.length > MAX_INPUT) {
            errors.push(`${which} is longer than ${MAX_INPUT} characters.`);
        } else inputs.push(trimmed);
    });
    return errors.length ? { ok: false, errors } : { ok: true, value: inputs };
}

/**
 * How many of `n` new items fit under the hourly limit, given the `created_at` of the list's
 * items: { ok } when all do, else the seconds until enough of the last hour's items age out.
 */
export function hourly_room(
    created: string[],
    n: number,
    now: number,
    limit = MAX_ITEMS_PER_HOUR
): { ok: true } | { ok: false; used: number; retry_after: number } {
    const since = now - HOUR_MS;
    const recent = created
        .map(c => Date.parse(c))
        .filter(t => Number.isFinite(t) && t > since)
        .sort((a, b) => a - b);
    if (recent.length + n <= limit) return { ok: true };
    if (n > limit) return { ok: false, used: recent.length, retry_after: HOUR_MS / 1000 };
    // The (recent + n - limit)-th oldest has to age out before n more fit
    const must_go = recent.length + n - limit;
    const at = recent[must_go - 1] + HOUR_MS;
    return {
        ok: false,
        used: recent.length,
        retry_after: Math.max(1, Math.ceil((at - now) / 1000))
    };
}

/** The list's webhook URL, with the token as a query parameter. */
export function webhook_url(origin: string, list_id: string, token: string): string {
    const url = new URL(`/api/lists/${encodeURIComponent(list_id)}/items`, origin);
    url.searchParams.set('token', token);
    return url.href;
}

/** A curl command that adds one item through the URL, the token in the Authorization header. */
export function curl_example(origin: string, list_id: string, token: string): string {
    const url = new URL(`/api/lists/${encodeURIComponent(list_id)}/items`, origin).href;
    return [
        `curl -X POST '${url}' \\`,
        `  -H 'Authorization: Bearer ${token}' \\`,
        `  -H 'Content-Type: application/json' \\`,
        `  -H "Idempotency-Key: $(uuidgen)" \\`,
        `  -d '{"items": ["Acme Corp, acme.com", "Globex, globex.com"]}'`
    ].join('\n');
}

/** The origin (scheme and host) the app was reached at, from the request's headers. */
export function request_origin(headers: { get(name: string): string | null }): string {
    const host = headers.get('x-forwarded-host') ?? headers.get('host') ?? 'localhost:3000';
    const proto =
        headers.get('x-forwarded-proto') ??
        (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? 'http' : 'https');
    return `${proto.split(',')[0].trim()}://${host.split(',')[0].trim()}`;
}
