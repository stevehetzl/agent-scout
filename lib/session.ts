import 'server-only';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
    allowed_logins,
    assert_not_demo,
    is_allowed,
    session_secret,
    sign_session,
    SESSION_DAYS,
    verify_session,
    type SessionUser
} from './auth.ts';

// The signed-in user, from a signed, http-only, SameSite=Lax cookie (lib/auth.ts signs it with
// DOCKET_SESSION_SECRET). The allow-list is checked on every request, so taking a login off
// DOCKET_ALLOWED_LOGINS shuts them out at once. A demo session (See the demo, app/auth/demo) is
// the shared demo user's: it needs no allow-list, and it can only read (require_writer).

export const SESSION_COOKIE = 'docket_session';
export const STATE_COOKIE = 'docket_oauth_state';

const secure = process.env.NODE_ENV === 'production';

export type Viewer =
    | { status: 'signed-out' }
    | { status: 'not-invited'; login: string }
    | { status: 'ok'; user: SessionUser };

/** Who is asking: nobody, someone not on the allow-list, or an allowed user. */
export async function viewer(): Promise<Viewer> {
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!token) return { status: 'signed-out' };
    const user = verify_session(token, session_secret(process.env.DOCKET_SESSION_SECRET));
    if (!user) return { status: 'signed-out' };
    if (user.demo) return { status: 'ok', user };
    if (!is_allowed(user.login, allowed_logins(process.env.DOCKET_ALLOWED_LOGINS))) {
        return { status: 'not-invited', login: user.login };
    }
    return { status: 'ok', user };
}

/**
 * The signed-in, allowed user, for every page and server action that touches lists. Anyone else
 * is sent to sign in, or to "not invited yet".
 */
export async function require_user(): Promise<SessionUser> {
    const v = await viewer();
    if (v.status === 'signed-out') redirect('/signin');
    if (v.status === 'not-invited') redirect('/not-invited');
    return v.user;
}

/**
 * The signed-in user who may change things: require_user, and a demo session is refused with a
 * DemoReadOnlyError (lib/auth.ts assert_not_demo). Every server action that writes, or that starts
 * research or a search, starts with this instead of require_user.
 */
export async function require_writer(): Promise<SessionUser> {
    return assert_not_demo(await require_user());
}

export async function start_session(user: SessionUser): Promise<void> {
    const token = sign_session(user, session_secret(process.env.DOCKET_SESSION_SECRET));
    (await cookies()).set(SESSION_COOKIE, token, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/',
        maxAge: SESSION_DAYS * 24 * 60 * 60
    });
}

export async function end_session(): Promise<void> {
    (await cookies()).delete(SESSION_COOKIE);
}

/** Remembers the OAuth `state` for ten minutes, for the callback to check. */
export async function remember_state(state: string): Promise<void> {
    (await cookies()).set(STATE_COOKIE, state, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/auth',
        maxAge: 10 * 60
    });
}

/** The remembered OAuth `state`, forgotten as it's read (each one is good for one sign-in). */
export async function take_state(): Promise<string | undefined> {
    const jar = await cookies();
    const state = jar.get(STATE_COOKIE)?.value;
    jar.set(STATE_COOKIE, '', { httpOnly: true, secure, sameSite: 'lax', path: '/auth', maxAge: 0 });
    return state;
}
