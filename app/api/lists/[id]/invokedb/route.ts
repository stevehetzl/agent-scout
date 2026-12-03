import { connection, type NextRequest } from 'next/server';
import { handle_invokedb_webhook } from '@/lib/invokedb-watch';
import { MAX_DELIVERY_BYTES } from '@/lib/invokedb-source';
import { read_body } from '@/lib/webhook';

// InvokeDB's row webhook for a list that watches a table in the user's own InvokeDB account (made
// by the user in InvokeDB: the table → Webhooks, event "row created", this URL). No sign-in: the
// `InvokeDB-Signature` HMAC is the check, done by lib/invokedb-watch.ts on the raw body.

export async function POST(request: NextRequest, ctx: RouteContext<'/api/lists/[id]/invokedb'>) {
    await connection(); // runs per request, never prerendered at build time
    const { id } = await ctx.params;
    const read = await read_body(request, MAX_DELIVERY_BYTES);
    const result = read.ok
        ? await handle_invokedb_webhook(read.text, request.headers, id)
        : { status: 413, body: { error: `The body is larger than ${MAX_DELIVERY_BYTES / 1024} KB.` } };
    return Response.json(result.body, {
        status: result.status,
        headers: { 'cache-control': 'no-store' }
    });
}
