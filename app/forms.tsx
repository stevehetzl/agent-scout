'use client';

import { useActionState, useState } from 'react';
import {
    add_items_action,
    create_list_action,
    research_action,
    rotate_webhook_token_action,
    type FormState
} from './actions';
import { FIELD_TYPES } from '@/lib/fields';
import { MAX_BRIEF, MAX_ITEMS_AT_ONCE, MAX_NAME } from '@/lib/lists';
import { MAX_STARTS_PER_REQUEST } from '@/lib/research-session';
import { MAX_INPUT, MAX_ITEMS_PER_HOUR, MAX_ITEMS_PER_REQUEST } from '@/lib/webhook-limits';

const initial: FormState = { errors: [] };

function Feedback({ state }: { state: FormState }) {
    if (state.errors.length) {
        return (
            <ul className="errors" aria-live="polite">
                {state.errors.map(e => (
                    <li key={e}>{e}</li>
                ))}
            </ul>
        );
    }
    return state.message ? (
        <p className="muted" aria-live="polite">
            {state.message}
        </p>
    ) : null;
}

export function NewListForm() {
    const [state, action, pending] = useActionState(create_list_action, initial);
    return (
        <form action={action} className="form">
            <label>
                Name
                <input name="name" required maxLength={MAX_NAME} defaultValue={state.values?.name} />
            </label>
            <label>
                What to find out about each item
                <textarea
                    name="brief"
                    required
                    rows={4}
                    maxLength={MAX_BRIEF}
                    placeholder="What they do, size, funding, tech stack, recent news"
                    defaultValue={state.values?.brief}
                />
            </label>
            <label>
                Fields (optional), one per line: <code>name | type | description</code>
                <textarea
                    name="fields"
                    rows={3}
                    placeholder={'employees | number | Head count\nwebsite | url'}
                    defaultValue={state.values?.fields}
                />
                <span className="muted">Types: {FIELD_TYPES.join(', ')} (text if left out).</span>
            </label>
            <Feedback state={state} />
            <button disabled={pending}>{pending ? 'Making…' : 'Make the list'}</button>
        </form>
    );
}

function CopyButton({ text, label }: { text: string; label: string }) {
    const [copied, set_copied] = useState(false);
    return (
        <button
            type="button"
            onClick={async () => {
                try {
                    await navigator.clipboard.writeText(text);
                    set_copied(true);
                    setTimeout(() => set_copied(false), 2000);
                } catch {
                    // No clipboard (an insecure page): the text is there to select by hand
                }
            }}
        >
            {copied ? 'Copied' : label}
        </button>
    );
}

/** The list's webhook URL, a curl example, and the button that makes a new token. */
export function WebhookPanel({
    list_id,
    url,
    curl
}: {
    list_id: string;
    /** null when the list has no token yet. */
    url: string | null;
    curl: string | null;
}) {
    const [state, action, pending] = useActionState(
        rotate_webhook_token_action.bind(null, list_id),
        initial
    );
    return (
        <div className="form">
            {url && curl ? (
                <>
                    <p>
                        POST JSON <code>{'{ "input": "..." }'}</code> or{' '}
                        <code>{'{ "items": ["...", ...] }'}</code> (at most {MAX_ITEMS_PER_REQUEST}{' '}
                        items, {MAX_INPUT} characters each) to this URL to add items from anywhere. The
                        token can go in the URL or in an <code>Authorization: Bearer</code> header. A
                        list takes at most {MAX_ITEMS_PER_HOUR} items an hour; send an{' '}
                        <code>Idempotency-Key</code> header to make retries safe. Keep the URL secret:
                        anyone with it can add items.
                    </p>
                    <pre className="pre">{url}</pre>
                    <p>
                        <CopyButton text={url} label="Copy the URL" />
                    </p>
                    <pre className="pre">{curl}</pre>
                    <p>
                        <CopyButton text={curl} label="Copy the example" />
                    </p>
                </>
            ) : (
                <p className="muted">This list has no webhook URL yet.</p>
            )}
            <form
                action={action}
                onSubmit={e => {
                    if (url && !confirm('Make a new URL? The current one stops working at once.')) {
                        e.preventDefault();
                    }
                }}
            >
                <Feedback state={state} />
                <button disabled={pending}>
                    {pending ? 'Making…' : url ? 'Make a new URL (rotate the token)' : 'Make a webhook URL'}
                </button>
            </form>
        </div>
    );
}

export function AddItemsForm({ list_id }: { list_id: string }) {
    const [state, action, pending] = useActionState(add_items_action.bind(null, list_id), initial);
    return (
        <form action={action} className="form">
            <label>
                Items, one per line (at most {MAX_ITEMS_AT_ONCE} at once)
                <textarea
                    name="items"
                    required
                    rows={6}
                    placeholder={'Acme Corp, acme.com\nGlobex, globex.com'}
                    defaultValue={state.values?.items}
                />
            </label>
            <Feedback state={state} />
            <button disabled={pending}>{pending ? 'Adding…' : 'Add items'}</button>
        </form>
    );
}

export function ResearchButton({ list_id, waiting }: { list_id: string; waiting: number }) {
    const [state, action, pending] = useActionState(research_action.bind(null, list_id), initial);
    return (
        <form action={action} className="form">
            <p className="muted">
                {waiting} item{waiting === 1 ? '' : 's'} waiting. Research starts at most{' '}
                {MAX_STARTS_PER_REQUEST} at a time.
            </p>
            <Feedback state={state} />
            <button disabled={pending}>{pending ? 'Starting…' : 'Research'}</button>
        </form>
    );
}
