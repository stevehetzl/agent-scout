// The limits of runner tokens, on their own so the settings form (a client component) can show
// them without bundling lib/runner.ts and its node:crypto.

/** Characters in a runner token's name at most. */
export const MAX_TOKEN_NAME = 60;
/** Runner tokens a user may have at once. */
export const MAX_TOKENS_PER_USER = 10;
