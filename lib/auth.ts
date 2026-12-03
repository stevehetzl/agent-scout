// Sign-in logic without the network or Next: the signed session token, the allow-list and the
// ownership check. lib/session.ts reads and writes the cookie; lib/github.ts talks to GitHub.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_DAYS = 7;
const MIN_SECRET = 32;

/**
 * What the session cookie holds: the docket_users row's id and the GitHub login. `demo` marks a
 * session of the shared, read-only demo user, started by See the demo without GitHub.
 */
export type SessionUser = { id: string; login: string; demo?: boolean };
type Payload = SessionUser & { exp: number };

/** The session secret, checked: at least 32 characters, else an error (never the secret itself). */
export function session_secret(value: string | undefined): string {
    if (!value || value.length < MIN_SECRET) {
        throw new Error(`DOCKET_SESSION_SECRET is not set or shorter than ${MIN_SECRET} characters`);
    }
    return value;
}

function mac(data: string, secret: string): string {
    return createHmac('sha256', secret).update(data).digest('base64url');
}

/** A token `payload.signature` for the session cookie, valid for SESSION_DAYS from `now`. */
export function sign_session(user: SessionUser, secret: string, now = Date.now()): string {
    const payload: Payload = {
        id: user.id,
        login: user.login,
        ...(user.demo ? { demo: true } : {}),
        exp: Math.floor(now / 1000) + SESSION_DAYS * 24 * 60 * 60
    };
    const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${data}.${mac(data, secret)}`;
}

/** The user in a session token, or null when it's missing, tampered with, malformed or expired. */
export function verify_session(
    token: string | undefined,
    secret: string,
    now = Date.now()
): SessionUser | null {
    if (!token) return null;
    const [data, signature, ...rest] = token.split('.');
    if (!data || !signature || rest.length) return null;
    if (!same(signature, mac(data, secret))) return null;
    try {
        const p: unknown = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
        if (!p || typeof p !== 'object') return null;
        const { id, login, exp, demo } = p as Record<string, unknown>;
        if (typeof id !== 'string' || !id || typeof login !== 'string' || !login) return null;
        if (typeof exp !== 'number' || exp * 1000 <= now) return null;
        if (demo !== undefined && demo !== true) return null;
        return demo ? { id, login, demo: true } : { id, login };
    } catch {
        return null;
    }
}

/** What a demo session is told when it tries to change something. */
export const DEMO_READ_ONLY = 'The demo is read only. Sign in with GitHub to make your own lists.';

/** Thrown by assert_not_demo: a demo session tried to write, or to start research or a search. */
export class DemoReadOnlyError extends Error {
    constructor() {
        super(DEMO_READ_ONLY);
        this.name = 'DemoReadOnlyError';
    }
}

/**
 * The one guard for everything that writes, or starts research or a search: a demo session is
 * refused before anything else runs, so it never reaches a write to InvokeDB, Anthropic or a
 * user's own InvokeDB. Server actions get it through lib/session.ts require_writer.
 */
export function assert_not_demo<T extends { demo?: boolean }>(user: T): T {
    if (user.demo) throw new DemoReadOnlyError();
    return user;
}

/** Compares two strings in constant time (for signatures and the OAuth state). */
export function same(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** A random value for the OAuth `state`, checked on the way back from GitHub. */
export function new_state(): string {
    return randomBytes(24).toString('base64url');
}

/**
 * DOCKET_ALLOWED_LOGINS (comma-separated GitHub logins) as a set of lowercase logins. Empty or
 * unset means nobody, so a fresh deploy is closed.
 */
export function allowed_logins(value: string | undefined): Set<string> {
    return new Set(
        (value ?? '')
            .split(',')
            .map(login => login.trim().toLowerCase())
            .filter(Boolean)
    );
}

/** Whether a GitHub login is on the allow-list (GitHub logins are case-insensitive). */
export function is_allowed(login: string, allowed: Set<string>): boolean {
    return !!login && allowed.has(login.toLowerCase());
}

/** Whether a list belongs to a user. A list without an owner belongs to nobody. */
export function owns(user_id: string, list: { user_id: string }): boolean {
    return !!user_id && !!list.user_id && list.user_id === user_id;
}

/** The URL that sends the browser to GitHub to sign in (no scope: the public profile only). */
export function github_authorize_url(client_id: string, redirect_uri: string, state: string): string {
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', client_id);
    url.searchParams.set('redirect_uri', redirect_uri);
    url.searchParams.set('state', state);
    url.searchParams.set('allow_signup', 'false');
    return url.href;
}
