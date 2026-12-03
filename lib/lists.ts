// Validating the form that makes a list, and parsing the lines pasted in as items. Pure logic,
// no network.

import { field_errors, parse_field_lines, type Field } from './fields.ts';

export const MAX_NAME = 100;
export const MAX_BRIEF = 4000;
export const MAX_ITEMS_AT_ONCE = 200;

export type ListInput = { name: string; brief: string; fields: Field[] };
export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/** The list form's values (name, brief, fields as `name | type | description` lines), checked. */
export function validate_list_form(form: {
    name?: unknown;
    brief?: unknown;
    fields?: unknown;
}): Checked<ListInput> {
    const name = typeof form.name === 'string' ? form.name.trim() : '';
    const brief = typeof form.brief === 'string' ? form.brief.trim() : '';
    const fields = parse_field_lines(typeof form.fields === 'string' ? form.fields : '');
    const errors: string[] = [];
    if (!name) errors.push('The list needs a name.');
    else if (name.length > MAX_NAME) errors.push(`The name is longer than ${MAX_NAME} characters.`);
    if (!brief) errors.push('Say what to find out about each item.');
    else if (brief.length > MAX_BRIEF)
        errors.push(`The brief is longer than ${MAX_BRIEF} characters.`);
    errors.push(...field_errors(fields));
    return errors.length ? { ok: false, errors } : { ok: true, value: { name, brief, fields } };
}

/** Pasted text as items: one per line, trimmed, blank lines ignored, at most 200 at once. */
export function parse_item_lines(text: unknown): Checked<string[]> {
    const lines = (typeof text === 'string' ? text : '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean);
    if (!lines.length) return { ok: false, errors: ['Paste at least one item, one per line.'] };
    if (lines.length > MAX_ITEMS_AT_ONCE) {
        return {
            ok: false,
            errors: [`At most ${MAX_ITEMS_AT_ONCE} items at once (that was ${lines.length}).`]
        };
    }
    return { ok: true, value: lines };
}

export const ITEM_STATUSES = ['new', 'queued', 'researching', 'done', 'failed'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** A stored status as one of ITEM_STATUSES; anything else is `new`. */
export function item_status(value: unknown): ItemStatus {
    return (ITEM_STATUSES as readonly unknown[]).includes(value) ? (value as ItemStatus) : 'new';
}

/** How many items have each status; an unknown status counts as new. */
export function count_by_status(items: Record<string, unknown>[]): Record<ItemStatus, number> {
    const counts: Record<ItemStatus, number> = { new: 0, queued: 0, researching: 0, done: 0, failed: 0 };
    for (const item of items) counts[item_status(item.status)]++;
    return counts;
}

/**
 * How old a list's stored counts may get before they're counted again even with no change
 * recorded since. InvokeDB has no conditional writes, so a count racing an item change (or a
 * change whose mark failed to save) can leave them wrong; this bounds how long.
 */
export const MAX_COUNT_AGE_MS = 60 * 60 * 1000;

/** The item counts stored on a list row, from their JSON text; null unless every status is there. */
export function parse_counts(json: unknown): Record<ItemStatus, number> | null {
    if (typeof json !== 'string' || !json.trim()) return null;
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        return null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const counts = {} as Record<ItemStatus, number>;
    for (const status of ITEM_STATUSES) {
        const n = (value as Record<string, unknown>)[status];
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return null;
        counts[status] = n;
    }
    return counts;
}

/**
 * A list row's stored counts if they're still current at `now` (ms): counted after the list's
 * items last changed and less than MAX_COUNT_AGE_MS ago. Null means count them again.
 */
export function current_counts(
    row: Record<string, unknown>,
    now: number
): Record<ItemStatus, number> | null {
    const counts = parse_counts(row.item_counts);
    if (!counts) return null;
    const counted = typeof row.counted_at === 'string' ? Date.parse(row.counted_at) : NaN;
    if (!Number.isFinite(counted) || counted > now || now - counted >= MAX_COUNT_AGE_MS) return null;
    const changed_at = row.items_changed_at;
    if (changed_at === undefined || changed_at === null || changed_at === '') return counts;
    const changed = typeof changed_at === 'string' ? Date.parse(changed_at) : NaN;
    return Number.isFinite(changed) && changed < counted ? counts : null;
}

/** A JSON object of answers (field name → value) from its stored text; {} when it isn't one. */
export function parse_answers(json: unknown): Record<string, unknown> {
    if (typeof json !== 'string' || !json.trim()) return {};
    try {
        const value: unknown = JSON.parse(json);
        return value && typeof value === 'object' && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}
