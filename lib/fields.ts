// A list's named fields: what to find out about each item, with a type. Stored as JSON text in
// docket_lists.fields. Pure logic, no network.

export const FIELD_TYPES = ['text', 'number', 'boolean', 'date', 'url'] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export type Field = { name: string; type: FieldType; description: string };

export const MAX_FIELDS = 30;
export const MAX_FIELD_NAME = 60;
export const MAX_FIELD_DESCRIPTION = 500;

export function is_field_type(value: unknown): value is FieldType {
    return typeof value === 'string' && (FIELD_TYPES as readonly string[]).includes(value);
}

/** Why a list of fields isn't valid; empty when it is. */
export function field_errors(fields: Field[]): string[] {
    const errors: string[] = [];
    if (fields.length > MAX_FIELDS) errors.push(`At most ${MAX_FIELDS} fields.`);
    const seen = new Set<string>();
    for (const f of fields) {
        const label = f.name ? `Field "${f.name}"` : 'A field';
        if (!f.name) errors.push('Every field needs a name.');
        else if (f.name.length > MAX_FIELD_NAME)
            errors.push(`${label}: the name is longer than ${MAX_FIELD_NAME} characters.`);
        if (!is_field_type(f.type))
            errors.push(`${label}: the type must be one of ${FIELD_TYPES.join(', ')}.`);
        if (f.description.length > MAX_FIELD_DESCRIPTION)
            errors.push(`${label}: the description is longer than ${MAX_FIELD_DESCRIPTION} characters.`);
        const key = f.name.toLowerCase();
        if (f.name && seen.has(key)) errors.push(`${label} appears twice.`);
        seen.add(key);
    }
    return errors;
}

/**
 * The fields of a list, from its stored JSON text. Never throws: anything that isn't a valid
 * array of fields gives [], and invalid entries are dropped.
 */
export function parse_fields(json: unknown): Field[] {
    if (typeof json !== 'string' || !json.trim()) return [];
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        return [];
    }
    if (!Array.isArray(value)) return [];
    const fields: Field[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== 'object') continue;
        const { name, type, description } = entry as Record<string, unknown>;
        if (typeof name !== 'string' || !name.trim() || !is_field_type(type)) continue;
        fields.push({
            name: name.trim(),
            type,
            description: typeof description === 'string' ? description : ''
        });
    }
    return fields;
}

/** Fields as the list form shows them: one `name | type | description` line each. */
export function field_lines(fields: Field[]): string {
    return fields
        .map(f => (f.description ? `${f.name} | ${f.type} | ${f.description}` : `${f.name} | ${f.type}`))
        .join('\n');
}

/**
 * Fields typed in the list form, one per line: `name | type | description`. The type defaults to
 * text and the description to empty; blank lines are ignored. Doesn't validate (field_errors
 * does), except that an unknown type is kept as typed so the error can name it.
 */
export function parse_field_lines(text: string): Field[] {
    return text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const [name = '', type = '', ...rest] = line.split('|');
            return {
                name: name.trim(),
                type: (type.trim().toLowerCase() || 'text') as FieldType,
                description: rest.join('|').trim()
            };
        });
}
