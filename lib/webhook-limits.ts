// The limits of a list's webhook URL, on their own so the list page (a client component) can show
// them without bundling lib/webhook.ts and its node:crypto.

/** The largest request body read, in bytes; past it → 413. */
export const MAX_BODY_BYTES = 64 * 1024;
/** Items in one request at most. */
export const MAX_ITEMS_PER_REQUEST = 50;
/** Characters in one item's input at most (after trimming). */
export const MAX_INPUT = 2000;
/** Items a list takes in any hour (the last 60 minutes) at most; past it → 429. */
export const MAX_ITEMS_PER_HOUR = 100;
export const HOUR_MS = 60 * 60 * 1000;
/** How long an Idempotency-Key's first response is given back. */
export const IDEMPOTENCY_MS = 24 * HOUR_MS;
export const MAX_IDEMPOTENCY_KEY = 255;
