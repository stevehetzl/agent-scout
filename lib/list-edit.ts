import 'server-only';
import { DEMO_READ_ONLY } from './auth.ts';
import { get_list, update_list } from './data.ts';
import { reconcile_answer_columns } from './invokedb-source.ts';
import { db, type InvokeDB } from './invokedb.ts';
import { validate_list_form, type ListInput } from './lists.ts';

// Editing a list's name, brief and fields, for app/actions.ts update_list_action: the same checks
// as making a list, and only the list's owner can change it. Kept out of the action so it can be
// tested with the database mocked.

export type EditListResult =
    | {
          ok: true;
          value: ListInput;
          /** Fields the watched InvokeDB table wrote back that are no longer on the list. */
          dropped_answer_columns: string[];
      }
    | { ok: false; errors: string[] };

/**
 * Checks the form like create_list_action does and saves it on the list, if the list belongs to
 * the user; another user's list reads as missing, the same as one that doesn't exist. Items
 * already researched keep their findings and answers. If the list watches an InvokeDB table, the
 * answer mapping loses the fields taken away (in the same write), so its settings stay saveable;
 * those fields are returned. A database error is thrown for the caller to report.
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
    if (list.demo) return { ok: false, errors: [DEMO_READ_ONLY] };
    const old_mapping = list.source?.answer_columns ?? {};
    const { answer_columns, dropped } = reconcile_answer_columns(old_mapping, checked.value.fields);
    const changed = JSON.stringify(answer_columns) !== JSON.stringify(old_mapping);
    await update_list(list, checked.value, client, list.source && changed ? answer_columns : undefined);
    return { ok: true, value: checked.value, dropped_answer_columns: dropped };
}
