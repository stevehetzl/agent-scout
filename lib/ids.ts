// Row ids. Pure logic, no network.

const ROW_ID = /^[0-9a-f]{24}$/i;

/**
 * Whether `id` can be an InvokeDB row `_id` (24 hex characters). InvokeDB answers 400 to a
 * filter on `_id` with anything else, so an id from a URL or a form is checked with this first
 * and a malformed one reads as missing.
 */
export function is_row_id(id: unknown): id is string {
    return typeof id === 'string' && ROW_ID.test(id);
}
