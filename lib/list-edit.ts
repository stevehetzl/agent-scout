import 'server-only';
import { get_list, update_list } from './data.ts';
import { db, type InvokeDB } from './invokedb.ts';
import { validate_list_form, type ListInput } from './lists.ts';

// Editing a list's name, brief and fields, for app/actions.ts update_list_action: the same checks
// as making a list, and only the list's owner can change it. Kept out of the action so it can be
// tested with the database mocked.

export type EditListResult = { ok: true; value: ListInput } | { ok: false; errors: string[] };

/**
 * Checks the form like create_list_action does and saves it on the list, if the list belongs to
 * the user; another user's list reads as missing, the same as one that doesn't exist. Nothing but
 * the list row changes: items already researched keep their findings and answers. A database
 * error is thrown for the caller to report.
 */
export async function edit_list(
    list_id: string,
    user_id: string,
    form: { name?: unknown; brief?: unknown; fields?: unknown },
    client: InvokeDB = db()
): Promise<EditListResult> {
    const checked = validate_list_form(form);
    if (!checked.ok) return checked;
    const list = await get_list(list_id, user_id, client);
    if (!list) return { ok: false, errors: ['That list no longer exists.'] };
    await update_list(list, checked.value, client);
    return checked;
}
