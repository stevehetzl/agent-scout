import { connection, NextResponse, type NextRequest } from 'next/server';
import { allowed_logins, is_allowed, same } from '@/lib/auth';
import { upsert_user } from '@/lib/data';
import { github_user } from '@/lib/github';
import { start_session, take_state } from '@/lib/session';

// Where GitHub sends the browser back: checks the `state`, asks GitHub who signed in, and starts
// a session only for a login on DOCKET_ALLOWED_LOGINS. Anyone else sees "not invited yet" and
// isn't saved.

export async function GET(request: NextRequest) {
    await connection(); // runs per request, never prerendered at build time
    const to = (path: string) => NextResponse.redirect(new URL(path, request.url));
    const params = request.nextUrl.searchParams;
    const code = params.get('code');
    const state = params.get('state');
    const expected = await take_state();
    if (!code || !state || !expected || !same(state, expected)) return to('/signin?error=1');

    const client_id = process.env.GITHUB_CLIENT_ID;
    const client_secret = process.env.GITHUB_CLIENT_SECRET;
    if (!client_id || !client_secret) {
        console.error('sign in: GITHUB_CLIENT_ID or GITHUB_CLIENT_SECRET is not set');
        return to('/signin?error=1');
    }

    try {
        const callback = new URL('/auth/callback', request.url).href;
        const gh = await github_user(code, callback, { client_id, client_secret });
        if (!is_allowed(gh.login, allowed_logins(process.env.DOCKET_ALLOWED_LOGINS))) {
            return to('/not-invited');
        }
        const id = await upsert_user(gh);
        await start_session({ id, login: gh.login });
    } catch (e) {
        // GitHubError and InvokeDBError messages never hold a secret, a code or a token
        console.error('sign in:', e instanceof Error ? e.message : e);
        return to('/signin?error=1');
    }
    return to('/');
}
