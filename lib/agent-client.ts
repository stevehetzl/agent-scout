import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { get_spend_rows } from './data.ts';
import { db, type InvokeDB } from './invokedb.ts';
import {
    budget_usd,
    discovery_budget,
    month_spend_usd,
    monthly_cap_usd,
    OUTCOME_EVENT_TYPES,
    session_budget,
    type SessionEvent,
    type SessionInfo
} from './research-session.ts';
import type { WriteBackDeps } from './write-back.ts';

// What research (lib/research.ts) and discovery (lib/discovery.ts) share: the parts of the
// Anthropic client they use, their injectable dependencies, and the month's spend against the cap.
// Tests pass a fake client and database, so they make no live calls.

/** The parts of the Anthropic client research and discovery use. */
export interface ResearchClient {
    beta: {
        sessions: {
            create(params: Anthropic.Beta.Sessions.SessionCreateParams): PromiseLike<{ id: string }>;
            retrieve(id: string): PromiseLike<SessionInfo>;
            events: {
                list(
                    id: string,
                    params: { types: (typeof OUTCOME_EVENT_TYPES)[number][]; order: 'asc' }
                ): AsyncIterable<SessionEvent>;
            };
        };
        webhooks: {
            unwrap(body: string, options: { headers: Record<string, string>; key?: string }): unknown;
        };
    };
}

export type ResearchDeps = {
    client?: ResearchClient;
    db?: InvokeDB;
    /** Defaults to process.env. */
    env?: Record<string, string | undefined>;
    /** The clock (ms), for when a runner's claim ran out; defaults to Date.now. */
    now?: () => number;
    /** How answers are written back to a watched InvokeDB table (lib/write-back.ts). */
    write_back?: Omit<WriteBackDeps, 'db'>;
};

let shared: Anthropic | undefined;

/** The app's Anthropic client, made on first use (so the build never needs the key). */
function anthropic(): ResearchClient {
    shared ??= new Anthropic();
    return shared;
}

export function resolve_deps(given: ResearchDeps) {
    return {
        client: given.client ?? anthropic(),
        db: given.db ?? db(),
        env: given.env ?? process.env
    };
}

export function why(e: unknown): string {
    // Anthropic and InvokeDB errors never contain a key
    return e instanceof Error ? e.message : String(e);
}

/**
 * The month's spend and the cap it's checked against, in dollars: costs of what finished this
 * month plus a full budget for each item session and each discovery session still running.
 */
export async function month_spend(d: {
    db: InvokeDB;
    env: Record<string, string | undefined>;
}): Promise<{ spent: number; cap: number; per_item: number; per_discovery: number }> {
    const per_item = budget_usd(session_budget(d.env.DOCKET_ITEM_BUDGET_USD));
    const per_discovery = budget_usd(discovery_budget(d.env.DOCKET_DISCOVERY_BUDGET_USD));
    const cap = monthly_cap_usd(d.env.DOCKET_MONTHLY_CAP_USD);
    const spent = month_spend_usd(await get_spend_rows(d.db), per_item, new Date(), per_discovery);
    return { spent, cap, per_item, per_discovery };
}
