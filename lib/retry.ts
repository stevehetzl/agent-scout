import 'server-only';
import { DEMO_READ_ONLY } from './auth.ts';
import {
    first_status,
    get_item,
    get_items,
    get_list,
    update_item,
    type Item,
    type List
} from './data.ts';
import { db as default_db } from './invokedb.ts';
import { start_next_batch, type ResearchDeps } from './research.ts';
import { MAX_STARTS_PER_REQUEST } from './research-session.ts';

// Retrying failed items, for app/actions.ts: a `failed` item goes back to `new` (its error and
// session id cleared) and research starts through start_next_batch, so the monthly cap applies.
// The failed attempt's cost_usd stays on the item: it still counts toward the month's spending
// (lib/research-session.ts month_spend_usd), and the retry's cost is added to it when the retry
// finishes (lib/research.ts handle_session_event). Only the list's owner can retry: another
// user's list or item reads as missing. Kept out of the actions so it can be tested with
// Anthropic and the database mocked.

export type RetryResult =
    | { ok: true; reset: number; started: number; waiting: number; capped: boolean }
    | { ok: false; error: string };

const MISSING_LIST = 'That list no longer exists.';

/**
 * Sets failed items back to `new` (`queued` on a list the owner's runner researches), keeping
 * their cost; how many were reset.
 */
async function reset_failed(list: List, items: Item[], given: ResearchDeps): Promise<number> {
    const client = given.db ?? default_db();
    const failed = items.filter(item => item.status === 'failed');
    const status = first_status(list);
    for (const item of failed) {
        await update_item(item, { status, error: '', session_id: '' }, client);
    }
    return failed.length;
}

async function reset_and_start(
    list: List,
    items: Item[],
    given: ResearchDeps
): Promise<RetryResult> {
    if (list.demo) return { ok: false, error: DEMO_READ_ONLY };
    const reset = await reset_failed(list, items, given);
    if (reset === 0) return { ok: true, reset, started: 0, waiting: 0, capped: false };
    const { started, waiting, capped } = await start_next_batch(list, given);
    return { ok: true, reset, started, waiting, capped };
}

/**
 * Retries one failed item, if its list belongs to the user. An item that isn't `failed` (it was
 * retried already, or never failed) is left alone. A database or Anthropic error is thrown for the
 * caller to report.
 */
export async function retry_item(
    item_id: string,
    user_id: string,
    given: ResearchDeps = {}
): Promise<RetryResult> {
    const client = given.db ?? default_db();
    const item = await get_item(item_id, user_id, client);
    if (!item) return { ok: false, error: 'That item no longer exists.' };
    const list = await get_list(item.list_id, user_id, client);
    if (!list) return { ok: false, error: MISSING_LIST };
    if (item.status !== 'failed') return { ok: false, error: 'Only a failed item can be retried.' };
    return reset_and_start(list, [item], { ...given, db: client });
}

/**
 * Retries a list's failed items, oldest first, at most MAX_STARTS_PER_REQUEST at a time (like
 * Research), if the list belongs to the user.
 */
export async function retry_failed_items(
    list_id: string,
    user_id: string,
    given: ResearchDeps = {}
): Promise<RetryResult> {
    const client = given.db ?? default_db();
    const list = await get_list(list_id, user_id, client);
    if (!list) return { ok: false, error: MISSING_LIST };
    const failed = (await get_items(list, client))
        .filter(item => item.list_id === list.id && item.status === 'failed')
        .reverse() // get_items is newest first
        .slice(0, MAX_STARTS_PER_REQUEST);
    return reset_and_start(list, failed, { ...given, db: client });
}
