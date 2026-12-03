import { connection, NextResponse, type NextRequest } from 'next/server';
import { get_demo_user } from '@/lib/data';
import { start_session } from '@/lib/session';

// See the demo (the button on the sign-in page): a session for the one shared demo user, made by
// `npm run seed-demo`, with no GitHub and no allow-list. The session is read only: every action
// that writes refuses it (lib/session.ts require_writer). Only reads InvokeDB.

export async function POST(request: NextRequest) {
    await connection(); // runs per request, never prerendered at build time
    // 303: the browser follows a POST's redirect with a GET
    const to = (path: string) => NextResponse.redirect(new URL(path, request.url), 303);
    try {
        const demo = await get_demo_user();
        if (!demo) {
            console.error('demo: no demo user; run `npm run seed-demo`');
            return to('/signin?error=demo');
        }
        await start_session({ id: demo.id, login: demo.login, demo: true });
    } catch (e) {
        // InvokeDBError messages never hold the key
        console.error('demo:', e instanceof Error ? e.message : e);
        return to('/signin?error=demo');
    }
    return to('/');
}
