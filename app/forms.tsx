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
            <ul className="callout callout-danger" role="alert">
                {state.errors.map(e => (
                    <li key={e}>{e}</li>
                ))}
            </ul>
        );
    }
    return state.message ? (
        <p className="callout callout-success" role="status">
            {state.message}
        </p>
    ) : null;
}

export function NewListForm() {
    const [state, action, pending] = useActionState(create_list_action, initial);
    return (
        <form action={action} className="form">
            <label className="field">
                Name
                <input
                    name="name"
                    required
                    maxLength={MAX_NAME}
                    placeholder="Seed-stage fintechs"
                    defaultValue={state.values?.name}
                />
            </label>
            <label className="field">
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
            <label className="field">
                <span>
                    Fields <span className="hint">(optional), one per line:</span>{' '}
                    <code>name | type | description</code>
                </span>
                <textarea
                    name="fields"
                    rows={3}
                    placeholder={'employees | number | Head count\nwebsite | url'}
                    defaultValue={state.values?.fields}
                />
                <span className="hint">Types: {FIELD_TYPES.join(', ')} (text if left out).</span>
            </label>
            <Feedback state={state} />
            <button className="btn-primary" disabled={pending}>
                {pending ? 'Making…' : 'Make the list'}
            </button>
        </form>
    );
}

function CopyButton({ text, label }: { text: string; label: string }) {
    const [copied, set_copied] = useState(false);
    return (
        <button
            type="button"
            className="btn-small"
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
                    <p className="muted small">
                        POST JSON <code>{'{ "input": "..." }'}</code> or{' '}
                        <code>{'{ "items": ["...", ...] }'}</code> (at most {MAX_ITEMS_PER_REQUEST}{' '}
                        items, {MAX_INPUT} characters each) to this URL to add items from anywhere. The
                        token can go in the URL or in an <code>Authorization: Bearer</code> header. A
                        list takes at most {MAX_ITEMS_PER_HOUR} items an hour; send an{' '}
                        <code>Idempotency-Key</code> header to make retries safe. Keep the URL secret:
                        anyone with it can add items.
                    </p>
                    <div className="code-block">
                        <div className="code-block-head">
                            <span>Webhook URL</span>
                            <CopyButton text={url} label="Copy the URL" />
                        </div>
                        <pre className="code">{url}</pre>
                    </div>
                    <div className="code-block">
                        <div className="code-block-head">
                            <span>Example</span>
                            <CopyButton text={curl} label="Copy the example" />
                        </div>
                        <pre className="code">{curl}</pre>
                    </div>
                </>
            ) : (
                <div className="empty empty-small">
                    This list has no webhook URL yet. Make one to add items from a script, a form or
                    another app.
                </div>
            )}
            <form
                action={action}
                className="form"
                onSubmit={e => {
                    if (url && !confirm('Make a new URL? The current one stops working at once.')) {
                        e.preventDefault();
                    }
                }}
            >
                <Feedback state={state} />
                <button className={url ? undefined : 'btn-primary'} disabled={pending}>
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
            <label className="field">
                <span>
                    Items, one per line{' '}
                    <span className="hint">(at most {MAX_ITEMS_AT_ONCE} at once)</span>
                </span>
                <textarea
                    name="items"
                    required
                    rows={6}
                    placeholder={'Acme Corp, acme.com\nGlobex, globex.com'}
                    defaultValue={state.values?.items}
                />
            </label>
            <Feedback state={state} />
            <button className="btn-primary" disabled={pending}>
                {pending ? 'Adding…' : 'Add items'}
            </button>
        </form>
    );
}

export function ResearchButton({ list_id, waiting }: { list_id: string; waiting: number }) {
    const [state, action, pending] = useActionState(research_action.bind(null, list_id), initial);
    return (
        <form action={action} className="research">
            <div className="research-bar">
                <p className="small">
                    <strong>
                        {waiting} item{waiting === 1 ? '' : 's'} waiting.
                    </strong>{' '}
                    <span className="muted">Research starts at most {MAX_STARTS_PER_REQUEST} at a time.</span>
                </p>
                <button className="btn-primary" disabled={pending}>
                    {pending ? 'Starting…' : 'Research'}
                </button>
            </div>
            <Feedback state={state} />
        </form>
    );
}
