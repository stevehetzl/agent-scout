import { handle_webhook } from '@/lib/research';

// Anthropic's webhook (Console → Manage → Webhooks, event `session.status_idled`): a research
// session went idle. Verified on the raw body before anything is read from it (lib/research.ts).
// No sign-in: the signature is the check.

export async function POST(request: Request) {
    const body = await request.text();
    const headers = Object.fromEntries(request.headers.entries());
    const { status, message } = await handle_webhook(body, headers);
    return new Response(message, { status, headers: { 'content-type': 'text/plain' } });
}
