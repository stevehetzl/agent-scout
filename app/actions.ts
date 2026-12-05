'use server';

import { refresh } from 'next/cache';
import { redirect } from 'next/navigation';
import { decrypt, encrypt, encryption_key } from '@/lib/crypto';
import {
    add_items,
    create_list,
    create_runner_token,
    delete_runner_token,
    get_list,
    get_runner_tokens,
    set_invokedb_source,
    set_webhook_token,
    type List,
    type SourceSettings
} from '@/lib/data';
import { add_suggestions, dismiss_suggestions, NOT_MANAGED, start_discovery } from '@/lib/discovery';
import { validate_discovery_form, type DiscoveryRequest } from '@/lib/discovery-session';
import { field_lines } from '@/lib/fields';
import { db, InvokeDB, InvokeDBError } from '@/lib/invokedb';
import { edit_list, type EditListResult } from '@/lib/list-edit';
import { validate_source_form } from '@/lib/invokedb-source';
import { parse_item_lines, validate_list_form } from '@/lib/lists';
import { start_next_batch } from '@/lib/research';
import { retry_failed_items, retry_item, type RetryResult } from '@/lib/retry';
import {
    can_use_managed,
    chosen_runner,
    hash_runner_token,
    MAX_TOKENS_PER_USER,
    new_runner_token,
    token_name
} from '@/lib/runner';
import { switch_runner } from '@/lib/runner-switch';
import { end_session, require_writer } from '@/lib/session';
import { new_webhook_token } from '@/lib/webhook';

// Every action that touches lists starts with require_writer(): an action is a public endpoint,
// whatever page its form is on. It refuses a demo session (read only) before anything else runs;
// test/demo.test.ts calls every action here as the demo and expects that refusal.

export type FormState = {
    errors: string[];
    message?: string;
    /** What was typed, given back after an error so nothing is lost. */
    values?: Record<string, string>;
    /** A runner token just made: shown once, never stored in the clear. */
    token?: string;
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
    const user = await require_writer();
    const values = {
        name: text(form, 'name'),
        brief: text(form, 'brief'),
        fields: text(form, 'fields'),
        runner: text(form, 'runner'),
        request: text(form, 'request'),
        count: text(form, 'count')
    };
    const checked = validate_list_form(values);
    // Only a login in DOCKET_MANAGED_LOGINS may have the app's key research its list
    const runner = chosen_runner(values.runner, user.login, process.env.DOCKET_MANAGED_LOGINS);
    // What to look for is optional: when given, the list starts with a search for its items
    const find = values.request.trim() ? validate_discovery_form(values) : null;
    // The search runs on the app's key too: refused before the list is made, not after
    const may_find = !find || can_use_managed(user.login, process.env.DOCKET_MANAGED_LOGINS);
    const errors = [
        ...(checked.ok ? [] : checked.errors),
        ...(runner.ok ? [] : runner.errors),
        ...(find && !find.ok ? find.errors : []),
        ...(may_find ? [] : [NOT_MANAGED])
    ];
    if (!checked.ok || !runner.ok || (find && !find.ok) || !may_find) return { errors, values };
    let list_id: string | null;
    try {
        list_id = await create_list({ ...checked.value, runner: runner.value }, user.id);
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
    if (!find) {
        refresh();
        return {
            errors: [],
            message:
                runner.value === 'local'
                    ? `Made the list "${checked.value.name}". Your runner researches its items.`
                    : `Made the list "${checked.value.name}".`
        };
    }
    const started = list_id
        ? await find_items({ id: list_id, user_id: user.id }, find.value)
        : { ok: false as const, error: COULD_NOT_FIND };
    if (!list_id || !started.ok) {
        refresh();
        return {
            errors: [
                `Made the list "${checked.value.name}", but the search for its items didn't start: ` +
                    `${started.ok ? COULD_NOT_FIND : started.error} Open the list to try again.`
            ]
        };
    }
    // The list's page shows the search running, then its suggestions
    redirect(`/lists/${encodeURIComponent(list_id)}`);
}

const COULD_NOT_FIND = 'The search could not be started. Try again in a moment.';

/** Starts a discovery for the list; never throws. */
async function find_items(list: Pick<List, 'id' | 'user_id'>, input: DiscoveryRequest) {
    try {
        return await start_discovery(list, input);
    } catch (e) {
        log_failure('find items', e);
        return { ok: false as const, error: COULD_NOT_FIND };
    }
}

/**
 * The Find items form: starts a search (one finder session) for candidates to add to the list.
 * Nothing is added or researched until the user picks from its suggestions.
 */
export async function find_items_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
    const values = { request: text(form, 'request'), count: text(form, 'count') };
    const checked = validate_discovery_form(values);
    if (!checked.ok) return { errors: checked.errors, values };
    let list: List | null;
    try {
        list = await get_list(list_id, user.id);
    } catch (e) {
        log_failure('find items', e);
        return { errors: [SAVE_FAILED], values };
    }
    if (!list) return { errors: ['That list no longer exists.'], values };
    const started = await find_items(list, checked.value);
    if (!started.ok) return { errors: [started.error], values };
    refresh();
    return {
        errors: [],
        message:
            `Looking for up to ${checked.value.count}. The suggestions appear on this page when the ` +
            'search ends, usually within a few minutes.',
        values
    };
}

/** "Research these": adds the ticked suggestions as items and starts their research. */
export async function add_suggestions_action(
    list_id: string,
    discovery_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
    const picked = form
        .getAll('pick')
        .map(v => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : -1));
    let list: List | null;
    try {
        list = await get_list(list_id, user.id);
    } catch (e) {
        log_failure('add suggestions', e);
        return { errors: [SAVE_FAILED] };
    }
    if (!list) return { errors: ['That list no longer exists.'] };
    let result: Awaited<ReturnType<typeof add_suggestions>>;
    try {
        result = await add_suggestions(list, discovery_id, picked, db());
    } catch (e) {
        log_failure('add suggestions', e);
        refresh();
        return {
            errors: [
                'Could not add all of them. Check the list, then press Research these again: ' +
                    'anything already added is left out.'
            ]
        };
    }
    if (!result.ok) {
        refresh();
        return { errors: [result.error] };
    }
    const { added, skipped } = result;
    const parts = [`Added ${added} item${added === 1 ? '' : 's'}.`];
    if (skipped > 0) parts.push(`${skipped} already on the list ${skipped === 1 ? 'was' : 'were'} left out.`);
    if (added > 0) parts.push(await research_next(list));
    refresh();
    return { errors: [], message: parts.filter(Boolean).join(' ') };
}

/** Puts the waiting suggestions away without adding any. */
export async function dismiss_suggestions_action(list_id: string, discovery_id: string): Promise<FormState> {
    const user = await require_writer();
    try {
        const list = await get_list(list_id, user.id);
        if (!list) return { errors: ['That list no longer exists.'] };
        await dismiss_suggestions(list, discovery_id, db());
    } catch (e) {
        log_failure('dismiss suggestions', e);
        return { errors: [SAVE_FAILED] };
    }
    refresh();
    return { errors: [], message: 'Dismissed.' };
}

/**
 * Changes a list's name, brief and fields, with the same checks as making one. Only its owner can:
 * another user's list reads as missing. Items researched from now on use the new brief and fields;
 * those already done keep their findings, and answers to a field taken away stay saved. A field
 * taken away is dropped from the watched InvokeDB table's answer mapping, and the message says so.
 */
export async function update_list_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
    const values = { name: text(form, 'name'), brief: text(form, 'brief'), fields: text(form, 'fields') };
    let result: EditListResult;
    try {
        result = await edit_list(list_id, user.id, values);
    } catch (e) {
        // An update writes the same values again when tried twice, so trying again is safe
        log_failure('update list', e);
        return { errors: [SAVE_FAILED], values };
    }
    if (!result.ok) return { errors: result.errors, values };
    refresh();
    const dropped = result.dropped_answer_columns;
    return {
        errors: [],
        message:
            'Saved. Items researched from now on use these.' +
            (dropped.length
                ? ` No longer written back to InvokeDB: ${dropped.map(f => `"${f}"`).join(', ')} (taken away from the fields).`
                : ''),
        values: { ...result.value, fields: field_lines(result.value.fields) }
    };
}

export async function add_items_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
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
    if (list.runner === 'local') {
        refresh();
        return { errors: [], message: `${added} They wait for your runner to research them.` };
    }
    const research = await research_next(list);
    refresh();
    return { errors: [], message: `${added} ${research}` };
}

/** Starts the list's next batch of new items; what happened, in a sentence. Never throws. */
async function research_next(list: List): Promise<string> {
    try {
        const { started, waiting, capped, not_allowed } = await start_next_batch(list);
        if (not_allowed) {
            return waiting > 0
                ? "This list can't be researched with the app's key (only the owner's lists can). " +
                      'Switch it to your own runner to research its items.'
                : '';
        }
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
    const user = await require_writer();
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

/** What a retry did, in a sentence or two. */
function retry_message(result: Extract<RetryResult, { ok: true }>): string {
    const { reset, started, waiting, capped } = result;
    if (reset === 0) return 'No failed items to retry.';
    const parts = [`Set ${reset} failed item${reset === 1 ? '' : 's'} back to new.`];
    if (started > 0) parts.push(`Started researching ${started} item${started === 1 ? '' : 's'}.`);
    if (capped) {
        parts.push(
            "This month's research budget is used up, so the rest wait. They can start next " +
                'month, or once running research finishes under budget.'
        );
    } else if (waiting > 0) {
        parts.push('Some items still wait: press Research to start them.');
    }
    return parts.join(' ');
}

async function retry(what: string, run: () => Promise<RetryResult>): Promise<FormState> {
    let result: RetryResult;
    try {
        result = await run();
    } catch (e) {
        log_failure(what, e);
        refresh();
        return { errors: ['The retry could not be started. Try again in a moment.'] };
    }
    if (!result.ok) return { errors: [result.error] };
    refresh();
    return { errors: [], message: retry_message(result) };
}

/** The Retry button on a failed item: back to `new`, then the list's next batch starts. */
export async function retry_item_action(item_id: string): Promise<FormState> {
    const user = await require_writer();
    return retry('retry item', () => retry_item(item_id, user.id));
}

/** The Retry failed button: the list's failed items (at most 10) back to `new`, then research. */
export async function retry_failed_action(list_id: string): Promise<FormState> {
    const user = await require_writer();
    return retry('retry failed items', () => retry_failed_items(list_id, user.id));
}

/**
 * Switches the list between Managed Agents and its owner's runner (the form's `runner`): its
 * waiting items follow. Only a login in DOCKET_MANAGED_LOGINS may switch to `managed`.
 */
export async function switch_runner_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
    let result;
    try {
        result = await switch_runner(list_id, user, text(form, 'runner'), process.env.DOCKET_MANAGED_LOGINS);
    } catch (e) {
        log_failure('switch runner', e);
        // The switch may have been saved part-way: the page shows where it stands
        refresh();
        return { errors: [SAVE_FAILED] };
    }
    if (!result.ok) return { errors: result.errors };
    refresh();
    const { runner, moved } = result;
    const items = `${moved} waiting item${moved === 1 ? '' : 's'}`;
    if (runner === 'local') {
        return {
            errors: [],
            message: moved
                ? `Your runner researches this list now: ${items} queued for it.`
                : 'Your runner researches this list now.'
        };
    }
    return {
        errors: [],
        message: moved
            ? `Docket researches this list now: ${items} wait for Research.`
            : 'Docket researches this list now.'
    };
}

/** Gives the list a new webhook token (or its first one): the old URL stops working at once. */
export async function rotate_webhook_token_action(list_id: string): Promise<FormState> {
    const user = await require_writer();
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

/**
 * Makes the list watch a table in the user's InvokeDB account. The key and the webhook secret are
 * encrypted before they're saved and never given back: an empty box keeps the stored one. The
 * key is tried on the table (one read) before anything is saved.
 */
export async function save_invokedb_source_action(
    list_id: string,
    _prev: FormState,
    form: FormData
): Promise<FormState> {
    const user = await require_writer();
    // Never the key or the secret: they aren't given back to the browser, even after an error
    const values = {
        table: text(form, 'table'),
        input_columns: text(form, 'input_columns'),
        answer_columns: text(form, 'answer_columns')
    };
    let list: List | null;
    try {
        list = await get_list(list_id, user.id);
    } catch (e) {
        log_failure('save invokedb source', e);
        return { errors: [SAVE_FAILED], values };
    }
    if (!list) return { errors: ['That list no longer exists.'], values };
    const stored = list.source;
    const checked = validate_source_form(
        { ...values, key: text(form, 'key'), secret: text(form, 'secret') },
        list.fields,
        { key: !!stored?.key, secret: !!stored?.secret }
    );
    if (!checked.ok) return { errors: checked.errors, values };
    const { table, input_columns, answer_columns, key, secret } = checked.value;

    let crypto_key: Buffer;
    try {
        crypto_key = encryption_key();
    } catch (e) {
        log_failure('save invokedb source', e);
        return {
            errors: ['Keys cannot be stored: the app has no encryption key set up (DOCKET_ENCRYPTION_KEY).'],
            values
        };
    }
    let key_plain: string;
    try {
        key_plain = key ?? decrypt(stored?.key ?? '', crypto_key);
    } catch (e) {
        log_failure('save invokedb source', e);
        return { errors: ['The stored API key could not be read. Paste it again.'], values };
    }
    const settings: SourceSettings = {
        table,
        input_columns,
        answer_columns,
        key: key ? encrypt(key, crypto_key) : (stored?.key ?? ''),
        secret: secret ? encrypt(secret, crypto_key) : (stored?.secret ?? '')
    };

    // One read of the table with the key, so a wrong key or table shows up now, not on the first row
    try {
        await new InvokeDB({ key: key_plain }).call('POST', 'query', table, { limit: 1 });
    } catch (e) {
        log_failure('try the invokedb key', e);
        const status = e instanceof InvokeDBError ? e.status : undefined;
        return {
            errors: [
                status === 401 || status === 403
                    ? `InvokeDB refused the API key (HTTP ${status}). Check it and that it can read and write "${table}".`
                    : status === 404 || status === 400
                      ? `InvokeDB has no table "${table}" for this key (HTTP ${status}). Check the name.`
                      : `Could not read "${table}" in InvokeDB${status ? ` (HTTP ${status})` : ''}. Try again in a moment.`
            ],
            values
        };
    }

    try {
        await set_invokedb_source(list, settings);
    } catch (e) {
        log_failure('save invokedb source', e);
        return { errors: [SAVE_FAILED], values };
    }
    refresh();
    return {
        errors: [],
        message: stored
            ? `Saved. The list watches "${table}".`
            : `Saved. Now add the webhook in InvokeDB (below) so new rows of "${table}" arrive here.`,
        values
    };
}

/** Stops the list watching its InvokeDB table, and forgets the key and the secret. */
export async function disconnect_invokedb_action(list_id: string): Promise<FormState> {
    const user = await require_writer();
    try {
        const list = await get_list(list_id, user.id);
        if (!list) return { errors: ['That list no longer exists.'] };
        await set_invokedb_source(list, null);
    } catch (e) {
        log_failure('disconnect invokedb', e);
        return { errors: [SAVE_FAILED] };
    }
    refresh();
    return {
        errors: [],
        message: 'Disconnected, and the key and secret are forgotten. Delete the webhook in InvokeDB too.'
    };
}

/**
 * Makes a runner token for the signed-in user. Only its hash is stored: the token is in the
 * answer once (`token`) and never again.
 */
export async function create_runner_token_action(_prev: FormState, form: FormData): Promise<FormState> {
    const user = await require_writer();
    const values = { name: text(form, 'name') };
    const name = token_name(values.name);
    if (!name.ok) return { errors: name.errors, values };
    const token = new_runner_token();
    try {
        const have = await get_runner_tokens(user.id);
        if (have.length >= MAX_TOKENS_PER_USER) {
            return {
                errors: [`You have ${MAX_TOKENS_PER_USER} runner tokens already: revoke one first.`],
                values
            };
        }
        await create_runner_token(user.id, name.value, hash_runner_token(token));
    } catch (e) {
        log_failure('create runner token', e);
        return { errors: [SAVE_FAILED], values };
    }
    refresh();
    return {
        errors: [],
        message: `Made the token "${name.value}". Copy it now: it isn't shown again.`,
        token
    };
}

/** Revokes one of the signed-in user's runner tokens: a runner using it is refused at once. */
export async function revoke_runner_token_action(token_id: string): Promise<FormState> {
    const user = await require_writer();
    try {
        // Another user's token reads as missing
        if (!(await delete_runner_token(token_id, user.id))) {
            return { errors: ['That token no longer exists.'] };
        }
    } catch (e) {
        log_failure('revoke runner token', e);
        return { errors: [SAVE_FAILED] };
    }
    refresh();
    return { errors: [], message: 'Revoked. A runner using it is refused from now on.' };
}

export async function sign_out_action(): Promise<void> {
    await end_session();
    redirect('/signin');
}
