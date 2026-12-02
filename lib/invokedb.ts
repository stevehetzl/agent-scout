import 'server-only';

// A small InvokeDB /api/v1 client for server code (the key never reaches a browser). Its shape
// follows agent-console's lib/invokedb.mjs. `fetch` and the wait between retries are injectable
// so tests run without the network.

const PAGE = 100; // rows per query page and per write
const RETRIES = 3; // after the first attempt, on 429 and 5xx
const MAX_WAIT_MS = 10_000; // a longer retry-after fails instead of outlasting the function

export type Row = { _id: string } & Record<string, unknown>;
export type Filter = { column: string; op: string; value: unknown };
export type Sort = { column: string; dir: 'asc' | 'desc' };
export type QueryOptions = { filters?: Filter[]; fields?: string[]; sort?: Sort[] };

export type InvokeDBOptions = {
    base?: string;
    key?: string;
    fetch?: typeof fetch;
    /** Waits `ms` milliseconds; tests pass one that doesn't. */
    sleep?: (ms: number) => Promise<void>;
};

/** An error from InvokeDB (an HTTP error, or no answer at all). Never contains the key. */
export class InvokeDBError extends Error {
    readonly service = 'invokedb';
    readonly status: number | undefined;
    /** For a failed `insert`: how many rows (the first ones, in order) were saved before it failed. */
    readonly saved: number;
    /**
     * For a failed `insert`: true when the failed batch may have been written anyway (a 5xx or
     * no answer at all), so rows after `saved` may or may not be in the table.
     */
    readonly unsure: boolean;

    constructor(
        message: string,
        options: { status?: number; cause?: unknown; saved?: number; unsure?: boolean } = {}
    ) {
        super(message, { cause: options.cause });
        this.name = 'InvokeDBError';
        this.status = options.status;
        this.saved = options.saved ?? 0;
        this.unsure = options.unsure ?? false;
    }
}

export class InvokeDB {
    readonly base: string;
    #key: string;
    #fetch: typeof fetch;
    #sleep: (ms: number) => Promise<void>;
    calls = 0;

    constructor(options: InvokeDBOptions = {}) {
        const key = options.key ?? process.env.INVOKEDB_API_KEY;
        if (!key) throw new InvokeDBError('INVOKEDB_API_KEY is not set (put it in .env.local)');
        const base = options.base ?? (process.env.INVOKEDB_BASE || 'https://api.invokedb.com');
        this.base = base.replace(/\/+$/, '');
        this.#key = key;
        this.#fetch = options.fetch ?? globalThis.fetch;
        this.#sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    }

    async call(method: string, action: string, table: string, body?: unknown): Promise<unknown> {
        const url = `${this.base}/api/v1/${action}?table=${encodeURIComponent(table)}`;
        for (let attempt = 1; ; attempt++) {
            this.calls++;
            let res: Response;
            try {
                res = await this.#fetch(url, {
                    method,
                    headers: {
                        authorization: `Bearer ${this.#key}`,
                        'content-type': 'application/json'
                    },
                    body: body === undefined ? undefined : JSON.stringify(body)
                });
            } catch (e) {
                const why = e instanceof Error ? e.message : String(e);
                throw new InvokeDBError(this.#redact(`${action} ${table}: ${why}`), { cause: e });
            }
            // A 429 was refused, so sending it again is safe. A `create` that got a 5xx may have
            // written its rows already, so it isn't retried (that could save them twice).
            const retryable = res.status === 429 || (res.status >= 500 && action !== 'create');
            if (retryable && attempt <= RETRIES) {
                const wait = retry_after_ms(res.headers.get('retry-after'), attempt);
                if (wait > MAX_WAIT_MS) {
                    throw new InvokeDBError(
                        `${action} ${table}: HTTP ${res.status}, asked to retry after ${wait / 1000}s`,
                        { status: res.status }
                    );
                }
                await this.#sleep(wait);
                continue;
            }
            const text = await res.text();
            if (!res.ok) {
                throw new InvokeDBError(
                    this.#redact(`${action} ${table}: HTTP ${res.status} ${text.slice(0, 500)}`),
                    { status: res.status }
                );
            }
            return text ? JSON.parse(text) : null;
        }
    }

    /** Every row matching the query, all pages. */
    async query_all<T extends Row = Row>(table: string, options: QueryOptions = {}): Promise<T[]> {
        const rows: T[] = [];
        let cursor: string | null = null;
        do {
            const page = (await this.call('POST', 'query', table, {
                ...options,
                limit: PAGE,
                cursor
            })) as { data?: T[]; next_cursor?: string | null } | null;
            rows.push(...(page?.data ?? []));
            cursor = page?.next_cursor ?? null;
        } while (cursor);
        return rows;
    }

    /**
     * Writes rows in batches, in order. If a batch fails, the InvokeDBError's `saved` says how
     * many rows the earlier batches saved, so the caller doesn't write them again. Its `unsure` is
     * true when the failed batch got a 5xx or no answer: it may have been written all the same.
     * Only a 4xx (including 429) means the failed batch was not saved.
     */
    async insert(table: string, rows: Record<string, unknown>[]): Promise<void> {
        for (let i = 0; i < rows.length; i += PAGE) {
            try {
                await this.call('POST', 'create', table, rows.slice(i, i + PAGE).map(drop_nulls));
            } catch (e) {
                if (!(e instanceof InvokeDBError)) throw e;
                const unsure = e.status === undefined || e.status >= 500;
                throw new InvokeDBError(e.message, { status: e.status, cause: e, saved: i, unsure });
            }
        }
    }

    /** Rows with their `_id` and the fields to change. */
    async update(table: string, rows: ({ _id: string } & Record<string, unknown>)[]): Promise<void> {
        for (let i = 0; i < rows.length; i += PAGE) {
            await this.call('PUT', 'update', table, rows.slice(i, i + PAGE));
        }
    }

    async delete(table: string, ids: string[]): Promise<void> {
        for (let i = 0; i < ids.length; i += PAGE) {
            await this.call('POST', 'delete', table, ids.slice(i, i + PAGE));
        }
    }

    #redact(message: string): string {
        return message.split(this.#key).join('[redacted]');
    }
}

/** How long to wait before retry `attempt`: the server's `retry-after` seconds, else 1s, 2s, 3s. */
export function retry_after_ms(header: string | null, attempt: number): number {
    const seconds = Number(header);
    return (header && Number.isFinite(seconds) && seconds >= 0 ? seconds : attempt) * 1000;
}

function drop_nulls(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== undefined));
}

let shared: InvokeDB | undefined;

/** The app's InvokeDB client, made on first use (so the build never needs the key). */
export function db(): InvokeDB {
    shared ??= new InvokeDB();
    return shared;
}
