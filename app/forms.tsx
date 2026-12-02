'use client';

import { useActionState } from 'react';
import { add_items_action, create_list_action, research_action, type FormState } from './actions';
import { FIELD_TYPES } from '@/lib/fields';
import { MAX_BRIEF, MAX_ITEMS_AT_ONCE, MAX_NAME } from '@/lib/lists';
import { MAX_STARTS_PER_REQUEST } from '@/lib/research-session';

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
