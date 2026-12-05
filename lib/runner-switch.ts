import 'server-only';
import { DEMO_READ_ONLY } from './auth.ts';
import { get_list, move_items_status, set_list_runner } from './data.ts';
import { db, type InvokeDB } from './invokedb.ts';
import { chosen_runner, type ListRunner } from './runner.ts';

// Switching a list between Managed Agents (the app's key) and its owner's runner, for
// app/actions.ts switch_runner_action. Only the list's owner can switch it, and only a login in
// DOCKET_MANAGED_LOGINS may switch to `managed` (lib/runner.ts chosen_runner). The waiting items
// follow the switch: `new` (waiting for Research) and `queued` (waiting for a runner) are the same
// thing for the two runners. Items `researching` are left alone: a managed session's result still
// comes by Anthropic's webhook, a runner's by lib/runner-api.ts. Kept out of the action so it can
// be tested with the database mocked.

export type SwitchResult =
    | { ok: true; runner: ListRunner; moved: number; unchanged: boolean }
    | { ok: false; errors: string[] };

/**
 * Switches the user's list to `choice` (`managed` or `local`), checked like a new list's choice
 * but never defaulted: an empty choice is an error. Another user's list reads as missing. The
 * list's runner is saved before its items move, so neither Research nor a runner's claim picks up
 * items for the runner the list is leaving. A database error is thrown for the caller to report.
 */
export async function switch_runner(
    list_id: string,
    user: { id: string; login: string },
    choice: unknown,
    managed_logins: string | undefined,
    client: InvokeDB = db()
): Promise<SwitchResult> {
    if (choice !== 'managed' && choice !== 'local') {
        return { ok: false, errors: ['Choose how the list is researched.'] };
    }
    const checked = chosen_runner(choice, user.login, managed_logins);
    if (!checked.ok) return checked;
    const runner = checked.value;
    const list = await get_list(list_id, user.id, client);
    if (!list) return { ok: false, errors: ['That list no longer exists.'] };
    if (list.demo) return { ok: false, errors: [DEMO_READ_ONLY] };
    if (list.runner !== runner) await set_list_runner(list, runner, client);
    // Moved even when the runner didn't change, so items left behind by an earlier switch that
    // failed part-way are put right by switching again
    const moved =
        runner === 'local'
            ? await move_items_status(list, 'new', 'queued', client)
            : await move_items_status(list, 'queued', 'new', client);
    return { ok: true, runner, moved, unchanged: list.runner === runner };
}
