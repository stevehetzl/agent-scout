import 'server-only';
import { decrypt } from './crypto.ts';
import { update_item, type Item, type List } from './data.ts';
import { db as app_db, InvokeDB, InvokeDBError } from './invokedb.ts';
import { write_back_row } from './invokedb-source.ts';

// Writing a researched item's short answers back to the row of the user's InvokeDB table it came
// from (`PUT /api/v1/update` with the user's own key, decrypted only here). A failed write-back is
// saved on the item (`writeback_error`, shown on the item page) and never fails the item.

export type WriteBackDeps = {
    /** The app's database, where the item is. */
    db?: InvokeDB;
    /** A client for the user's InvokeDB account with their key; tests pass a fake. */
    source_client?: (key: string) => InvokeDB;
    /** The key DOCKET_ENCRYPTION_KEY holds; defaults to the environment's. */
    encryption_key?: Buffer;
};

export type WriteBack = 'written' | 'nothing' | 'failed';

/**
 * Writes `answers` to the item's source row through the columns the list maps them to. Nothing
 * when the item didn't come from the list's table or no mapped field has an answer. Never throws.
 */
export async function write_back(
    item: Pick<Item, 'id' | 'list_id' | 'source_row_id' | 'writeback_error'>,
    list: (Pick<List, 'source'> & Partial<Pick<List, 'demo'>>) | null,
    answers: Record<string, unknown>,
    deps: WriteBackDeps = {}
): Promise<WriteBack> {
    if (list?.demo) return 'nothing'; // a demo list is never written back
    const source = list?.source;
    if (!item.source_row_id || !source?.table) return 'nothing';
    const row = write_back_row(item.source_row_id, answers, source.answer_columns);
    if (!row) return 'nothing';
    const make = deps.source_client ?? (key => new InvokeDB({ key }));
    let problem: string;
    try {
        if (!source.key) throw new Error('no key');
        const key = deps.encryption_key ? decrypt(source.key, deps.encryption_key) : decrypt(source.key);
        await make(key).update(source.table, [row]);
        if (item.writeback_error) await clear_error(item, deps);
        return 'written';
    } catch (e) {
        // InvokeDB errors are redacted of the key; only the status reaches the page
        console.error(`write-back: item ${item.id}:`, e instanceof Error ? e.message : String(e));
        problem = explain(e, source.table);
    }
    try {
        await update_item(item, { writeback_error: problem }, deps.db ?? app_db());
    } catch (e) {
        console.error(`write-back: saving the error on item ${item.id}:`, e instanceof Error ? e.message : e);
    }
    return 'failed';
}

async function clear_error(item: Pick<Item, 'id' | 'list_id'>, deps: WriteBackDeps) {
    try {
        await update_item(item, { writeback_error: '' }, deps.db ?? app_db());
    } catch {
        // The answers are written; a stale message is all that's left
    }
}

/** Why the write-back failed, for the item page: never the key or InvokeDB's raw answer. */
function explain(e: unknown, table: string): string {
    const what = `The answers could not be written back to the row in InvokeDB table "${table}"`;
    if (e instanceof InvokeDBError) {
        if (e.status === 401 || e.status === 403) {
            return `${what}: InvokeDB refused the API key (HTTP ${e.status}). Check that it can write the table.`;
        }
        if (e.status === 404) return `${what}: InvokeDB has no such table or row (HTTP 404).`;
        if (e.status !== undefined) return `${what}: InvokeDB answered HTTP ${e.status}. Check the column names.`;
        return `${what}: InvokeDB could not be reached.`;
    }
    return `${what}: the stored API key could not be read. Save it again in the list's settings.`;
}
