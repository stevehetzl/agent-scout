import { connection, type NextRequest } from 'next/server';
import { handle_list_webhook } from '@/lib/list-webhook';

// A list's webhook URL: POST { "input": "..." } or { "items": ["...", ...] } with the list's token
// (`?token=` or `Authorization: Bearer`) to add items from anywhere. lib/list-webhook.ts does the
// work; this only turns its answer into a Response.

export async function POST(request: NextRequest, ctx: RouteContext<'/api/lists/[id]/items'>) {
    await connection(); // runs per request, never prerendered at build time
    const { id } = await ctx.params;
    const result = await handle_list_webhook(request, id);
    return Response.json(result.body, {
        status: result.status,
        headers: { 'cache-control': 'no-store', ...result.headers }
    });
}
