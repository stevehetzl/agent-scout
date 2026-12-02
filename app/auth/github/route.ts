import { connection, NextResponse, type NextRequest } from 'next/server';
import { github_authorize_url, new_state } from '@/lib/auth';
import { remember_state } from '@/lib/session';

// Starts the sign-in: remembers a random `state` in a cookie and sends the browser to GitHub,
// which sends it back to /auth/callback.

export async function GET(request: NextRequest) {
    await connection(); // runs per request, never prerendered at build time
    const client_id = process.env.GITHUB_CLIENT_ID;
    if (!client_id) {
        console.error('sign in: GITHUB_CLIENT_ID is not set');
        return NextResponse.redirect(new URL('/signin?error=1', request.url));
    }
    const state = new_state();
    await remember_state(state);
    const callback = new URL('/auth/callback', request.url).href;
    return NextResponse.redirect(github_authorize_url(client_id, callback, state));
}
