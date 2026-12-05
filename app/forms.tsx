'use client';

import Link from 'next/link';
import { useActionState, useState, type ReactNode } from 'react';
import {
    add_items_action,
    add_suggestions_action,
    create_list_action,
    create_runner_token_action,
    dismiss_suggestions_action,
    find_items_action,
    update_list_action,
    disconnect_invokedb_action,
    research_action,
    retry_failed_action,
    retry_item_action,
    revoke_runner_token_action,
    save_invokedb_source_action,
    rotate_webhook_token_action,
    switch_runner_action,
    type FormState
} from './actions';
import { DEFAULT_DISCOVERY_COUNT, MAX_DISCOVERY_COUNT, MAX_REQUEST } from '@/lib/discovery-session';
import { FIELD_TYPES } from '@/lib/fields';
import { MAX_BRIEF, MAX_ITEMS_AT_ONCE, MAX_NAME } from '@/lib/lists';
import { MAX_STARTS_PER_REQUEST } from '@/lib/research-session';
import { MAX_TOKEN_NAME } from '@/lib/runner-limits';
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

/** The name, brief and fields boxes, for making a list and for editing one. */
function ListInputs({ values }: { values?: Record<string, string> }) {
    return (
        <>
            <label className="field">
                Name
                <input
                    name="name"
                    required
                    maxLength={MAX_NAME}
                    placeholder="Seed-stage fintechs"
                    defaultValue={values?.name}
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
                    defaultValue={values?.brief}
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
                    defaultValue={values?.fields}
                />
                <span className="hint">Types: {FIELD_TYPES.join(', ')} (text if left out).</span>
            </label>
        </>
    );
}

/** What to look for and how many: the Find items form's boxes, also on the new-list form. */
function FindInputs({ values, optional }: { values?: Record<string, string>; optional?: boolean }) {
    return (
        <div className="find-inputs">
            <label className="field">
                <span>
                    What to look for{' '}
                    {optional && (
                        <span className="hint">(optional: an agent finds the items for you to confirm)</span>
                    )}
                </span>
                <textarea
                    name="request"
                    required={!optional}
                    rows={2}
                    maxLength={MAX_REQUEST}
                    placeholder="Low-profile 75% mechanical keyboards under $200, available in the US"
                    defaultValue={values?.request}
                />
            </label>
            <label className="field">
                How many
                <input
                    name="count"
                    type="number"
                    min={1}
                    max={MAX_DISCOVERY_COUNT}
                    step={1}
                    defaultValue={values?.count || String(DEFAULT_DISCOVERY_COUNT)}
                />
            </label>
        </div>
    );
}

/**
 * The form that makes a list. `can_manage` is whether the user may have the app's key research it
 * (DOCKET_MANAGED_LOGINS); only then is there a choice. Everyone else's lists are researched by
 * their own runner, and the server checks that too.
 */
export function NewListForm({ can_manage }: { can_manage: boolean }) {
    const [state, action, pending] = useActionState(create_list_action, initial);
    const runner = state.values?.runner || 'managed';
    return (
        <form action={action} className="form">
            <ListInputs values={state.values} />
            {can_manage ? (
                <fieldset className="field choice">
                    <legend>Who researches it</legend>
                    <label>
                        <input type="radio" name="runner" value="managed" defaultChecked={runner !== 'local'} />
                        <span>Docket, on Claude Managed Agents (the app&apos;s API key)</span>
                    </label>
                    <label>
                        <input type="radio" name="runner" value="local" defaultChecked={runner === 'local'} />
                        <span>
                            Your own runner, with your Claude subscription (
                            <Link href="/settings">runner tokens</Link>)
                        </span>
                    </label>
                </fieldset>
            ) : (
                <p className="hint">
                    Your own runner researches this list&apos;s items, with your Claude subscription. Make
                    a runner token in <Link href="/settings">Settings</Link> to set it up.
                </p>
            )}
            {/* Finding items runs on the app's key too, so only for the same logins */}
            {can_manage && <FindInputs values={state.values} optional />}
            <Feedback state={state} />
            <button className="btn-primary" disabled={pending}>
                {pending ? 'Making…' : 'Make the list'}
            </button>
        </form>
    );
}

/**
 * Switches a list between Docket (Managed Agents) and its owner's runner. `can_manage` is whether
 * the user may have the app's key research it (DOCKET_MANAGED_LOGINS): without it, the only switch
 * offered is to their runner, and the server refuses `managed` too.
 */
export function RunnerSwitch({
    list_id,
    runner,
    can_manage
}: {
    list_id: string;
    runner: 'managed' | 'local';
    can_manage: boolean;
}) {
    const [state, action, pending] = useActionState(switch_runner_action.bind(null, list_id), initial);
    const to = runner === 'local' ? 'managed' : 'local';
    if (to === 'managed' && !can_manage) return null;
    return (
        <form action={action} className="research">
            <input type="hidden" name="runner" value={to} />
            <div className="research-bar">
                <p className="small muted">
                    {to === 'local'
                        ? 'Switch to your own runner: waiting items are queued for it.'
                        : "Switch to Docket (the app's key): waiting items wait for Research."}{' '}
                    Items being researched finish where they started.
                </p>
                <button disabled={pending}>
                    {pending ? 'Switching…' : to === 'local' ? 'Use my runner' : 'Use Docket'}
                </button>
            </div>
            <Feedback state={state} />
        </form>
    );
}

/** Makes a runner token; the new token is shown once, here, and never again. */
export function RunnerTokenForm() {
    const [state, action, pending] = useActionState(create_runner_token_action, initial);
    return (
        <form action={action} className="form">
            <label className="field">
                Name
                <input
                    name="name"
                    required
                    maxLength={MAX_TOKEN_NAME}
                    placeholder="Mac mini"
                    defaultValue={state.values?.name}
                />
            </label>
            <Feedback state={state} />
            {state.token && (
                <div className="code-block">
                    <div className="code-block-head">
                        <span>DOCKET_RUNNER_TOKEN</span>
                        <CopyButton text={state.token} label="Copy the token" />
                    </div>
                    <pre className="code">{state.token}</pre>
                </div>
            )}
            <button className="btn-primary" disabled={pending}>
                {pending ? 'Making…' : 'Make a runner token'}
            </button>
        </form>
    );
}

/** Revokes a runner token, after asking. */
export function RevokeTokenButton({ token_id, name }: { token_id: string; name: string }) {
    const [state, action, pending] = useActionState(
        revoke_runner_token_action.bind(null, token_id),
        initial
    );
    return (
        <form
            action={action}
            onSubmit={e => {
                if (!confirm(`Revoke "${name}"? A runner using it stops at once.`)) e.preventDefault();
            }}
        >
            <Feedback state={state} />
            <button className="btn-small" disabled={pending}>
                {pending ? 'Revoking…' : 'Revoke'}
            </button>
        </form>
    );
}

/**
 * The list's brief card: `children` (the brief and fields, read-only) with an Edit button that
 * swaps them for a form like NewListForm, filled in with the list's name, brief and fields.
 */
export function EditList({
    list_id,
    name,
    brief,
    fields,
    read_only,
    children
}: {
    list_id: string;
    name: string;
    brief: string;
    /** The fields as `name | type | description` lines. */
    fields: string;
    /** No Edit button (the demo). */
    read_only?: boolean;
    children: ReactNode;
}) {
    const [editing, set_editing] = useState(false);
    const [state, action, pending] = useActionState(update_list_action.bind(null, list_id), initial);
    return (
        <>
            <div className="section-head">
                <h2 id="brief-heading">{editing ? 'Edit the list' : 'What to find out'}</h2>
                {!editing && !read_only && (
                    <button type="button" className="btn-small" onClick={() => set_editing(true)}>
                        Edit
                    </button>
                )}
            </div>
            {editing ? (
                <form action={action} className="form">
                    <p className="muted small">
                        Changes apply to items researched from now on. Items already done keep their
                        findings, and answers to a field you take away stay saved.
                    </p>
                    <ListInputs values={state.values ?? { name, brief, fields }} />
                    <Feedback state={state} />
                    <div className="form-buttons">
                        <button className="btn-primary" disabled={pending}>
                            {pending ? 'Saving…' : 'Save'}
                        </button>
                        <button type="button" disabled={pending} onClick={() => set_editing(false)}>
                            {state.message ? 'Close' : 'Cancel'}
                        </button>
                    </div>
                </form>
            ) : (
                children
            )}
        </>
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

/**
 * The settings of the InvokeDB table a list watches, and how to make the webhook in InvokeDB. It
 * gets whether a key and a secret are stored, never them (they don't leave the server).
 */
export function InvokeDBPanel({
    list_id,
    url,
    table,
    input_columns,
    answer_columns,
    has_key,
    has_secret,
    field_names
}: {
    list_id: string;
    /** The URL InvokeDB's webhook posts to. */
    url: string;
    table: string;
    /** The item columns, comma-separated. */
    input_columns: string;
    /** The answer mapping, `field | column` lines. */
    answer_columns: string;
    has_key: boolean;
    has_secret: boolean;
    field_names: string[];
}) {
    const [state, action, pending] = useActionState(
        save_invokedb_source_action.bind(null, list_id),
        initial
    );
    const [off_state, disconnect, disconnecting] = useActionState(
        disconnect_invokedb_action.bind(null, list_id),
        initial
    );
    const connected = !!table;
    const v = state.values;
    return (
        <div className="form">
            <ol className="muted small steps">
                <li>
                    In InvokeDB, make an API key that can read and write the table, and fill in the form
                    below.
                </li>
                <li>
                    In InvokeDB, open the table → <strong>Webhooks</strong> and add a webhook with the
                    URL below and the event <strong>row created</strong>. Docket can&apos;t make it for
                    you: InvokeDB only lets a signed-in user manage webhooks.
                </li>
                <li>Paste that webhook&apos;s signing secret below and save.</li>
            </ol>
            <p className="muted small">
                Each new row becomes an item and is researched. When it&apos;s done, the answers of
                the mapped fields are written back into the row.
            </p>
            <div className="code-block">
                <div className="code-block-head">
                    <span>Webhook URL for InvokeDB</span>
                    <CopyButton text={url} label="Copy the URL" />
                </div>
                <pre className="code">{url}</pre>
            </div>
            <form action={action} className="form">
                <label className="field">
                    Table
                    <input name="table" required placeholder="leads" defaultValue={v?.table ?? table} />
                </label>
                <label className="field">
                    <span>
                        Columns that make the item <span className="hint">(comma-separated)</span>
                    </span>
                    <input
                        name="input_columns"
                        required
                        placeholder="company, website"
                        defaultValue={v?.input_columns ?? input_columns}
                    />
                </label>
                <label className="field">
                    <span>
                        Write answers back <span className="hint">(optional), one per line:</span>{' '}
                        <code>field | column</code>
                    </span>
                    <textarea
                        name="answer_columns"
                        rows={3}
                        placeholder={
                            field_names.length
                                ? field_names
                                      .slice(0, 3)
                                      .map(f => `${f} | ${f}`)
                                      .join('\n')
                                : 'This list has no fields to write back.'
                        }
                        defaultValue={v?.answer_columns ?? answer_columns}
                    />
                    {field_names.length > 0 && (
                        <span className="hint">Fields: {field_names.join(', ')}.</span>
                    )}
                </label>
                <label className="field">
                    <span>
                        InvokeDB API key{' '}
                        <span className="hint">{has_key ? '(set: leave empty to keep it, or paste a new one to replace it)' : ''}</span>
                    </span>
                    <input
                        name="key"
                        type="password"
                        autoComplete="off"
                        required={!has_key}
                        placeholder={has_key ? 'Set' : 'Paste the key'}
                    />
                </label>
                <label className="field">
                    <span>
                        Webhook signing secret{' '}
                        <span className="hint">{has_secret ? '(set: leave empty to keep it, or paste a new one to replace it)' : ''}</span>
                    </span>
                    <input
                        name="secret"
                        type="password"
                        autoComplete="off"
                        required={!has_secret}
                        placeholder={has_secret ? 'Set' : "Paste the webhook's secret"}
                    />
                </label>
                <Feedback state={state} />
                <button className="btn-primary" disabled={pending}>
                    {pending ? 'Checking…' : connected ? 'Save' : 'Connect the table'}
                </button>
            </form>
            {connected && (
                <form
                    action={disconnect}
                    className="form"
                    onSubmit={e => {
                        if (!confirm('Stop watching the table and forget its key and secret?')) e.preventDefault();
                    }}
                >
                    <Feedback state={off_state} />
                    <button disabled={disconnecting}>{disconnecting ? 'Disconnecting…' : 'Disconnect'}</button>
                </form>
            )}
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

/** The Find items form: starts a search for candidates; "Find more" once the list has had one. */
export function FindItemsForm({
    list_id,
    request,
    count,
    again,
    running
}: {
    list_id: string;
    /** The last search's request and count, to fill the form with. */
    request: string;
    count: string;
    /** The list has had a search: the button says Find more. */
    again: boolean;
    /** A search is running: the button is off until it ends. */
    running: boolean;
}) {
    const [state, action, pending] = useActionState(find_items_action.bind(null, list_id), initial);
    return (
        <form action={action} className="form">
            <FindInputs values={state.values ?? { request, count }} />
            <p className="muted small">
                Nothing is researched until you pick from the suggestions. Items already on the list
                are never suggested again.
            </p>
            <Feedback state={state} />
            <button className="btn-primary" disabled={pending || running}>
                {pending ? 'Starting…' : running ? 'Searching…' : again ? 'Find more' : 'Find items'}
            </button>
        </form>
    );
}

/** Retry on one failed item, on its row of the list and on its own page. */
export function RetryItemButton({ item_id }: { item_id: string }) {
    const [state, action, pending] = useActionState(retry_item_action.bind(null, item_id), initial);
    return (
        <form action={action} className="retry">
            <button className="btn-small" disabled={pending}>
                {pending ? 'Retrying…' : 'Retry'}
            </button>
            <Feedback state={state} />
        </form>
    );
}

export type Suggestion = { name: string; reason: string; source_url: string };

/**
 * A finished search's suggestions, each with its reason, its source and a checkbox (all ticked),
 * and "Research these", which adds the ticked ones as items and starts their research.
 */
export function Suggestions({
    list_id,
    discovery_id,
    suggestions,
    item_budget_usd
}: {
    list_id: string;
    discovery_id: string;
    suggestions: Suggestion[];
    /** What one item's research may cost at most, to show what's about to be spent; null if unknown. */
    item_budget_usd: number | null;
}) {
    const [state, action, pending] = useActionState(
        add_suggestions_action.bind(null, list_id, discovery_id),
        initial
    );
    const [off_state, dismiss, dismissing] = useActionState(
        dismiss_suggestions_action.bind(null, list_id, discovery_id),
        initial
    );
    const [ticked, set_ticked] = useState(() => suggestions.map(() => true));
    const n = ticked.filter(Boolean).length;
    return (
        <div className="form">
            <form action={action} className="form">
                <ul className="suggestions">
                    {suggestions.map((s, i) => (
                        <li key={`${i}-${s.name}`} className="suggestion">
                            <label>
                                <input
                                    type="checkbox"
                                    name="pick"
                                    value={i}
                                    checked={ticked[i]}
                                    onChange={e =>
                                        set_ticked(t => t.map((v, j) => (j === i ? e.target.checked : v)))
                                    }
                                />
                                <span>
                                    <strong>{s.name}</strong>
                                    {s.reason && <span className="muted"> {s.reason}</span>}{' '}
                                    <a
                                        href={s.source_url}
                                        className="small"
                                        target="_blank"
                                        rel="noopener noreferrer nofollow"
                                    >
                                        Source
                                    </a>
                                </span>
                            </label>
                        </li>
                    ))}
                </ul>
                <p className="muted small">
                    {n} ticked.
                    {item_budget_usd !== null && n > 0 && (
                        <>
                            {' '}
                            Researching them costs at most ${(n * item_budget_usd).toFixed(2)} (up to $
                            {item_budget_usd.toFixed(2)} each).
                        </>
                    )}
                </p>
                <Feedback state={state} />
                <button className="btn-primary" disabled={pending || dismissing || n === 0}>
                    {pending ? 'Adding…' : 'Research these'}
                </button>
            </form>
            <form action={dismiss} className="form">
                <Feedback state={off_state} />
                <button disabled={pending || dismissing}>{dismissing ? 'Dismissing…' : 'Dismiss them all'}</button>
            </form>
        </div>
    );
}

/** Retry failed on a list with failed items: at most MAX_STARTS_PER_REQUEST at a time. */
export function RetryFailedButton({ list_id, failed }: { list_id: string; failed: number }) {
    const [state, action, pending] = useActionState(retry_failed_action.bind(null, list_id), initial);
    return (
        <form action={action} className="research">
            <div className="research-bar">
                <p className="small">
                    <strong>
                        {failed} item{failed === 1 ? '' : 's'} failed.
                    </strong>{' '}
                    <span className="muted">Retry starts at most {MAX_STARTS_PER_REQUEST} at a time.</span>
                </p>
                <button disabled={pending}>
                    {pending ? 'Retrying…' : 'Retry failed'}
                </button>
            </div>
            <Feedback state={state} />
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
