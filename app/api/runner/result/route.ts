import { connection } from 'next/server';
import { handle_result } from '@/lib/runner-api';

// A runner (runner/docket-runner.mjs) sends back what it found for an item it claimed. Bearer
// runner token, no session cookie; lib/runner-api.ts does the work.

export async function POST(request: Request) {
    await connection(); // runs per request, never prerendered at build time
    const result = await handle_result(request);
    return Response.json(result.body, {
        status: result.status,
        headers: { 'cache-control': 'no-store', ...result.headers }
    });
}
