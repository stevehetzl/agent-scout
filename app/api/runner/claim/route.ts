import { connection } from 'next/server';
import { handle_claim } from '@/lib/runner-api';

// A runner (runner/docket-runner.mjs) claims queued items of its user's `local` lists. Bearer
// runner token, no session cookie; lib/runner-api.ts does the work.

export async function POST(request: Request) {
    await connection(); // runs per request, never prerendered at build time
    const result = await handle_claim(request);
    return Response.json(result.body, {
        status: result.status,
        headers: { 'cache-control': 'no-store', ...result.headers }
    });
}
