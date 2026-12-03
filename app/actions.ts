'use server';

import { refresh } from 'next/cache';
import { redirect } from 'next/navigation';
import { add_items, create_list, get_list, set_webhook_token, type List } from '@/lib/data';
import { InvokeDBError } from '@/lib/invokedb';
import { parse_item_lines, validate_list_form } from '@/lib/lists';
import { start_next_batch } from '@/lib/research';
import { end_session, require_user } from '@/lib/session';
import { new_webhook_token } from '@/lib/webhook';

// Every action that touches lists starts with require_user(): an action is a public endpoint,
// whatever page its form is on.

export type FormState = {
    errors: string[];
    message?: string;
    /** What was typed, given back after an error so nothing is lost. */
    values?: Record<string, string>;
};

const SAVE_FAILED = 'Could not save to the database. Try again in a moment.';

function text(form: FormData, name: string): string {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
}

function log_failure(what: string, e: unknown) {
    // InvokeDBError messages never contain the key (lib/invokedb.ts redacts it)
    console.error(`${what}:`, e instanceof Error ? e.message : e);
}

export async function create_list_action(_prev: FormState, form: FormData): Promise<FormState> {
    const user = await require_user();
    const values = { name: text(form, 'name'), brief: text(form, 'brief'), fields: text(form, 'fields') };
    const checked = validate_list_form(values);
    if (!checked.ok) return { errors: checked.errors, values };
    try {
        await create_list(checked.value, user.id);
    } catch (e) {
        log_failure('create list', e);
        if (e instanceof InvokeDBError && e.unsure) {
            // The list may have been written anyway (a 5xx or no answer): the user checks the
            // lists before making it again, so it isn't made twice.
            refresh();
            return {
                errors: [
                    "The database didn't confirm the list: it may have been saved anyway. " +
                        'Check the lists below before making it again.'
                ],
                values
            };
        }
        return { errors: [SAVE_FAILED], values };
    }
    refresh();
    return { errors: [], message: `Made the list "${checked.value.name}".` };
}

export async function add_items_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_user();
    const values = { items: text(form, 'items') };
    const checked = parse_item_lines(values.items);
    if (!checked.ok) return { errors: checked.errors, values };
    let list: List | null;
    try {
        // Another user's list reads as missing, the same as one that doesn't exist
        list = await get_list(list_id, user.id);
        if (!list) return { errors: ['That list no longer exists.'], values };
        await add_items(list, checked.value);
    } catch (e) {
        log_failure('add items', e);
        const saved = e instanceof InvokeDBError ? e.saved : 0;
        if (e instanceof InvokeDBError && e.unsure) {
            // The failed batch may have been written anyway (a 5xx or no answer), so its lines
            // aren't presented as unsaved: the user checks the list before adding them again.
            refresh();
            const done =
                saved > 0
                    ? `Added ${saved} of ${checked.value.length} items. The database didn't confirm the rest`
                    : "The database didn't confirm the items";
            return {
                errors: [
                    `${done}: some or all of them may have been saved anyway. ` +
                        'Check the list before adding the lines below again.'
                ],
                values: { items: checked.value.slice(saved).join('\n') }
            };
        }
        if (saved > 0) {
            // Give back only the lines that weren't saved, so trying again adds none twice.
            refresh();
            return {
                errors: [
                    `Added ${saved} of ${checked.value.length} items; the rest weren't saved. ` +
                        'Try again in a moment with the lines left below.'
                ],
                values: { items: checked.value.slice(saved).join('\n') }
            };
        }
        return { errors: [SAVE_FAILED], values };
    }
    const n = checked.value.length;
    const added = `Added ${n} item${n === 1 ? '' : 's'}.`;
    const research = await research_next(list);
    refresh();
    return { errors: [], message: `${added} ${research}` };
}

/** Starts the list's next batch of new items; what happened, in a sentence. Never throws. */
async function research_next(list: List): Promise<string> {
    try {
        const { started, waiting, capped } = await start_next_batch(list);
        const parts = [];
        if (started > 0) parts.push(`Started researching ${started} item${started === 1 ? '' : 's'}.`);
        if (capped) {
            parts.push(
                "This month's research budget is used up, so the rest wait. They can start next " +
                    'month, or once running research finishes under budget.'
            );
        } else if (waiting > 0) {
            parts.push(
                started > 0
                    ? 'More are waiting: press Research to start the next ones.'
                    : 'The research could not be started. Press Research to try again.'
            );
        }
        return parts.join(' ');
    } catch (e) {
        log_failure('start research', e);
        return 'The research could not be started. Press Research to try again.';
    }
}

/** The Research button: starts the next batch of the list's new items. */
export async function research_action(list_id: string): Promise<FormState> {
    const user = await require_user();
    let list: List | null;
    try {
        list = await get_list(list_id, user.id);
    } catch (e) {
        log_failure('research', e);
        return { errors: [SAVE_FAILED] };
    }
    if (!list) return { errors: ['That list no longer exists.'] };
    const message = await research_next(list);
    refresh();
    return { errors: [], message: message || 'No new items to research.' };
}

/** Gives the list a new webhook token (or its first one): the old URL stops working at once. */
export async function rotate_webhook_token_action(list_id: string): Promise<FormState> {
    const user = await require_user();
    try {
        const list = await get_list(list_id, user.id);
        if (!list) return { errors: ['That list no longer exists.'] };
        await set_webhook_token(list, new_webhook_token());
    } catch (e) {
        log_failure('rotate webhook token', e);
        return { errors: [SAVE_FAILED] };
    }
    refresh();
    return { errors: [], message: 'Made a new URL. The old one no longer works.' };
}

export async function sign_out_action(): Promise<void> {
    await end_session();
    redirect('/signin');
}
