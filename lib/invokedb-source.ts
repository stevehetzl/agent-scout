// Watching a table in the user's own InvokeDB account, the pure parts: the settings form, checking
// an `InvokeDB-Signature`, reading a row webhook delivery, the item text a row makes and the row
// update that writes an item's answers back. No network; lib/invokedb-watch.ts handles a delivery
// with the database and lib/write-back.ts writes the answers.
//
// InvokeDB's row webhook (its src/core/webhook/webhook.ts): JSON
// { id, event, created_at, webhook_id, table: { id, name } | null, rows: [{ _id, <column>: value }] }
// with event row.created, row.updated, row.deleted or ping, at most 100 rows a delivery. Header
// `InvokeDB-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, possibly with
// more than one v1. A non-2xx answer is delivered again later.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Field } from './fields.ts';
import type { Checked } from './lists.ts';
import { MAX_INPUT } from './webhook-limits.ts';

/** How far a signature's timestamp may be from now, in seconds. */
export const SIGNATURE_TOLERANCE_S = 5 * 60;
/** The largest delivery read, in bytes (100 rows); past it → 413. */
export const MAX_DELIVERY_BYTES = 1024 * 1024;
export const MAX_TABLE_NAME = 100;
export const MAX_COLUMN_NAME = 100;
export const MAX_INPUT_COLUMNS = 10;
export const MAX_SECRET = 1000;

/** A list's watched table, as stored on the list. `key` and `secret` are encrypted (lib/crypto.ts). */
export type InvokeDBSource = {
    table: string;
    /** The columns whose values, joined, make an item's text. */
    input_columns: string[];
    /** List field name → the column its answer is written to. */
    answer_columns: Record<string, string>;
    /** The user's InvokeDB API key, encrypted; '' when not set. */
    key: string;
    /** The InvokeDB webhook's signing secret, encrypted; '' when not set. */
    secret: string;
};

// ---------- The stored settings ----------

/** The column names from their stored JSON text; [] when it isn't an array of strings. */
export function parse_columns_json(json: unknown): string[] {
    const value = parse_json(json);
    return Array.isArray(value) ? value.filter((c): c is string => typeof c === 'string' && !!c) : [];
}

/** The field → column mapping from its stored JSON text; {} when it isn't an object of strings. */
export function parse_mapping_json(json: unknown): Record<string, string> {
    const value = parse_json(json);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
        Object.entries(value).filter((e): e is [string, string] => typeof e[1] === 'string' && !!e[1])
    );
}

function parse_json(json: unknown): unknown {
    if (typeof json !== 'string' || !json.trim()) return undefined;
    try {
        return JSON.parse(json);
    } catch {
        return undefined;
    }
}

/** The mapping as the form shows it: one `field | column` line each. */
export function mapping_lines(mapping: Record<string, string>): string {
    return Object.entries(mapping)
        .map(([field, column]) => `${field} | ${column}`)
        .join('\n');
}

/**
 * The mapping kept when a list's fields change: an entry whose field is still on the list stays,
 * under the field's current spelling (names match case-insensitively, as in validate_source_form);
 * the others are dropped and their field names returned, so the settings stay saveable.
 */
export function reconcile_answer_columns(
    mapping: Record<string, string>,
    fields: Pick<Field, 'name'>[]
): { answer_columns: Record<string, string>; dropped: string[] } {
    const by_name = new Map(fields.map(f => [f.name.toLowerCase(), f.name]));
    const answer_columns: Record<string, string> = {};
    const dropped: string[] = [];
    for (const [field, column] of Object.entries(mapping)) {
        const current = by_name.get(field.toLowerCase());
        if (current && !(current in answer_columns)) answer_columns[current] = column;
        else dropped.push(field);
    }
    return { answer_columns, dropped };
}

// ---------- The settings form ----------

export type SourceForm = {
    table: string;
    input_columns: string[];
    answer_columns: Record<string, string>;
    /** A new API key typed in; null keeps the stored one. */
    key: string | null;
    /** A new webhook secret typed in; null keeps the stored one. */
    secret: string | null;
};

/**
 * The settings form checked: the table, the item columns (comma-separated), the answer mapping
 * (`field | column` lines, fields of the list only) and the key and secret, each required unless
 * one is stored already (an empty box keeps it).
 */
export function validate_source_form(
    form: { table?: unknown; input_columns?: unknown; answer_columns?: unknown; key?: unknown; secret?: unknown },
    fields: Pick<Field, 'name'>[],
    stored: { key: boolean; secret: boolean }
): Checked<SourceForm> {
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    const errors: string[] = [];

    const table = text(form.table);
    if (!table) errors.push('Name the InvokeDB table to watch.');
    else if (table.length > MAX_TABLE_NAME) errors.push(`The table name is longer than ${MAX_TABLE_NAME} characters.`);

    const input_columns = [
        ...new Set(
            text(form.input_columns)
                .split(',')
                .map(c => c.trim())
                .filter(Boolean)
        )
    ];
    if (!input_columns.length) errors.push('Name at least one column that makes the item text.');
    if (input_columns.length > MAX_INPUT_COLUMNS) errors.push(`At most ${MAX_INPUT_COLUMNS} item columns.`);
    for (const c of input_columns) {
        if (c.length > MAX_COLUMN_NAME) errors.push(`Column "${c.slice(0, 20)}…" is longer than ${MAX_COLUMN_NAME} characters.`);
    }

    const answer_columns: Record<string, string> = {};
    const by_name = new Map(fields.map(f => [f.name.toLowerCase(), f.name]));
    for (const line of text(form.answer_columns).split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [left = '', ...rest] = line.split('|');
        const field_name = left.trim();
        const column = rest.join('|').trim();
        const field = by_name.get(field_name.toLowerCase());
        if (!field) {
            errors.push(
                fields.length
                    ? `"${field_name}" is not one of the list's fields (${fields.map(f => f.name).join(', ')}).`
                    : 'This list has no fields, so there are no answers to write back.'
            );
        } else if (!column) errors.push(`Field "${field}": name the column to write it to (field | column).`);
        else if (column === '_id') errors.push(`Field "${field}": the _id column can't be written.`);
        else if (column.length > MAX_COLUMN_NAME) errors.push(`Field "${field}": the column name is too long.`);
        else if (field in answer_columns) errors.push(`Field "${field}" appears twice.`);
        else answer_columns[field] = column;
    }
    const targets = Object.values(answer_columns);
    if (new Set(targets).size !== targets.length) errors.push('Two fields are written to the same column.');

    const key = text(form.key) || null;
    if (!key && !stored.key) errors.push('Paste an InvokeDB API key that can read and write the table.');
    if (key && (key.length > MAX_SECRET || /\s/.test(key))) errors.push("That doesn't look like an API key.");
    const secret = text(form.secret) || null;
    if (!secret && !stored.secret) errors.push("Paste the signing secret of the table's webhook in InvokeDB.");
    if (secret && (secret.length > MAX_SECRET || /\s/.test(secret))) {
        errors.push("That doesn't look like a webhook signing secret.");
    }

    return errors.length
        ? { ok: false, errors }
        : { ok: true, value: { table, input_columns, answer_columns, key, secret } };
}

// ---------- The signature ----------

/** The `InvokeDB-Signature` header for `body` at unix time `t` (seconds), as InvokeDB makes it. */
export function sign_delivery(body: string, secret: string, t: number): string {
    return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' };

/**
 * Whether `header` signs the raw `body` with `secret`: its `t` within SIGNATURE_TOLERANCE_S of
 * `now_ms`, and any of its `v1` values equal to the HMAC (compared in constant time).
 */
export function verify_signature(
    body: string,
    header: string | null,
    secret: string,
    now_ms: number
): SignatureCheck {
    if (!header) return { ok: false, reason: 'missing' };
    if (!secret) return { ok: false, reason: 'mismatch' };
    let t: number | null = null;
    const sent: string[] = [];
    for (const part of header.split(',')) {
        const at = part.indexOf('=');
        if (at < 0) continue;
        const name = part.slice(0, at).trim();
        const value = part.slice(at + 1).trim();
        if (name === 't' && /^\d{1,12}$/.test(value)) t = Number(value);
        else if (name === 'v1' && /^[0-9a-f]{64}$/i.test(value)) sent.push(value.toLowerCase());
    }
    if (t === null || !sent.length) return { ok: false, reason: 'malformed' };
    if (Math.abs(now_ms / 1000 - t) > SIGNATURE_TOLERANCE_S) return { ok: false, reason: 'stale' };
    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest();
    // Every v1 is compared, so the time doesn't say which one (if any) matched
    let match = false;
    for (const hex of sent) {
        if (timingSafeEqual(Buffer.from(hex, 'hex'), expected)) match = true;
    }
    return match ? { ok: true } : { ok: false, reason: 'mismatch' };
}

// ---------- The delivery ----------

export type SourceRow = { _id: string } & Record<string, unknown>;
export type Delivery = {
    id: string;
    event: string;
    table: { id: unknown; name: string } | null;
    rows: SourceRow[];
};

/** A delivery's JSON body read; its rows without a string `_id` are dropped. */
export function parse_delivery(text: string): Checked<Delivery> {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return { ok: false, errors: ['The body is not JSON.'] };
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, errors: ['The body is not a JSON object.'] };
    }
    const b = body as Record<string, unknown>;
    if (typeof b.event !== 'string' || !b.event) return { ok: false, errors: ['The body has no event.'] };
    const t = b.table as Record<string, unknown> | null | undefined;
    const table = t && typeof t === 'object' && typeof t.name === 'string' ? { id: t.id, name: t.name } : null;
    const rows = Array.isArray(b.rows)
        ? b.rows.filter(
              (r): r is SourceRow =>
                  !!r && typeof r === 'object' && typeof (r as SourceRow)._id === 'string' && !!(r as SourceRow)._id
          )
        : [];
    return { ok: true, value: { id: typeof b.id === 'string' ? b.id : '', event: b.event, table, rows } };
}

/**
 * The item text a row makes: the values of `columns`, in order, joined with ", " (empty ones left
 * out), on one line and cut at MAX_INPUT characters. '' when the row has none of them.
 */
export function row_input(row: Record<string, unknown>, columns: string[]): string {
    const parts = columns
        .map(c => row[c])
        .map(v => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)))
        .map(v => v.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    return parts.join(', ').slice(0, MAX_INPUT).trim();
}

// ---------- Writing the answers back ----------

/** An answer as a cell value: text and numbers as they are, yes/no for booleans, else JSON. */
export function cell_value(value: unknown): string | number | undefined {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'string' || typeof value === 'number') return value;
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    return JSON.stringify(value);
}

/**
 * The update for the source row: each mapped field's answer in its column. An answer that wasn't
 * found (null) leaves its column alone. Null when there's nothing to write.
 */
export function write_back_row(
    row_id: string,
    answers: Record<string, unknown>,
    mapping: Record<string, string>
): ({ _id: string } & Record<string, string | number>) | null {
    const cells: Record<string, string | number> = {};
    for (const [field, column] of Object.entries(mapping)) {
        const value = cell_value(answers[field]);
        if (value !== undefined && column !== '_id') cells[column] = value;
    }
    return row_id && Object.keys(cells).length ? { _id: row_id, ...cells } : null;
}

/** The URL InvokeDB's webhook posts to for a list. */
export function invokedb_webhook_url(origin: string, list_id: string): string {
    return new URL(`/api/lists/${encodeURIComponent(list_id)}/invokedb`, origin).href;
}
