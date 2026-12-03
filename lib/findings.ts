// The agents' result formats (the researcher's, then the finder's): a JSON Schema (given to the
// agent in its system prompt) and a hand-written validator for what comes back. Pure: no network,
// no keys.

export const CONFIDENCE_LEVELS = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof CONFIDENCE_LEVELS)[number];

export type Answer = string | number | boolean | null;

export interface Finding {
    claim: string;
    source_url: string;
    source_title: string;
    quote: string;
    confidence: Confidence;
}

export interface ResearchResult {
    summary: string;
    answers: Record<string, Answer>;
    findings: Finding[];
}

export type ParseResult = { ok: true; value: ResearchResult } | { ok: false; error: string };

export const RESEARCH_RESULT_SCHEMA = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'ResearchResult',
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'answers', 'findings'],
    properties: {
        summary: {
            type: 'string',
            description: 'A short summary of what was found about the item.'
        },
        answers: {
            type: 'object',
            description:
                'One answer per field asked for in the brief, keyed by the field name. null when not found.',
            additionalProperties: { type: ['string', 'number', 'boolean', 'null'] }
        },
        findings: {
            type: 'array',
            description: 'The claims behind the summary and the answers, each from a page that was read.',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['claim', 'source_url', 'source_title', 'quote', 'confidence'],
                properties: {
                    claim: { type: 'string', description: 'One claim, in your own words.' },
                    source_url: {
                        type: 'string',
                        format: 'uri',
                        description: 'The http(s) URL of the page the claim comes from.'
                    },
                    source_title: { type: 'string', description: 'The title of that page.' },
                    quote: {
                        type: 'string',
                        description: 'A short exact quote from that page that supports the claim.'
                    },
                    confidence: { type: 'string', enum: [...CONFIDENCE_LEVELS] }
                }
            }
        }
    }
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
    } catch {
        return false;
    }
}

function isAnswer(value: unknown): value is Answer {
    return (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))
    );
}

/** Checks a parsed value against the result format. Unknown keys are dropped. */
export function validateResearchResult(value: unknown): ParseResult {
    if (!isPlainObject(value)) return { ok: false, error: 'the result is not a JSON object' };

    if (typeof value.summary !== 'string') return { ok: false, error: '"summary" must be a string' };

    if (!isPlainObject(value.answers)) return { ok: false, error: '"answers" must be an object' };
    const answers: Record<string, Answer> = {};
    for (const [key, answer] of Object.entries(value.answers)) {
        if (!isAnswer(answer)) {
            return { ok: false, error: `answers["${key}"] must be a string, a number, a boolean or null` };
        }
        answers[key] = answer;
    }

    if (!Array.isArray(value.findings)) return { ok: false, error: '"findings" must be an array' };
    const findings: Finding[] = [];
    for (const [i, finding] of value.findings.entries()) {
        const at = `findings[${i}]`;
        if (!isPlainObject(finding)) return { ok: false, error: `${at} must be an object` };
        for (const field of ['claim', 'source_url', 'source_title', 'quote'] as const) {
            if (typeof finding[field] !== 'string') {
                return { ok: false, error: `${at}.${field} must be a string` };
            }
        }
        const { claim, source_url, source_title, quote, confidence } = finding as Record<string, string>;
        if (claim.trim() === '') return { ok: false, error: `${at}.claim is empty` };
        if (quote.trim() === '') return { ok: false, error: `${at}.quote is empty` };
        if (!isHttpUrl(source_url)) return { ok: false, error: `${at}.source_url is not an http(s) URL` };
        if (!(CONFIDENCE_LEVELS as readonly unknown[]).includes(confidence)) {
            return { ok: false, error: `${at}.confidence must be one of ${CONFIDENCE_LEVELS.join(', ')}` };
        }
        findings.push({ claim, source_url, source_title, quote, confidence: confidence as Confidence });
    }

    return { ok: true, value: { summary: value.summary, answers, findings } };
}

/** The index of the `}` closing the object opened at `start`, skipping strings; -1 if none. */
function matchingBrace(text: string, start: number): number {
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (ch === '\\') i++;
            else if (ch === '"') inString = false;
        } else if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/** The last top-level JSON object in `text` (prose or code fences around it are fine). */
export function extractLastJsonObject(text: string): unknown | undefined {
    let last: unknown = undefined;
    let i = text.indexOf('{');
    while (i !== -1) {
        const end = matchingBrace(text, i);
        let next = i + 1;
        if (end !== -1) {
            try {
                last = JSON.parse(text.slice(i, end + 1));
                next = end + 1;
            } catch {
                // Not JSON (e.g. a stray brace in prose): keep looking from the next brace.
            }
        }
        i = text.indexOf('{', next);
    }
    return last;
}

/** Pulls the last JSON object out of an agent's final message and checks it with `validate`. */
function parseLast<T>(
    text: string,
    validate: (value: unknown) => { ok: true; value: T } | { ok: false; error: string }
): { ok: true; value: T } | { ok: false; error: string } {
    const value = extractLastJsonObject(text);
    if (value === undefined) return { ok: false, error: 'no JSON object found in the agent\'s message' };
    const result = validate(value);
    return result.ok ? result : { ok: false, error: `invalid result: ${result.error}` };
}

/** Pulls the last JSON object out of the agent's final message and validates it. */
export function parseResearchResult(text: string): ParseResult {
    return parseLast(text, validateResearchResult);
}

// The finder agent's result format (FINDER_SYSTEM_PROMPT in lib/research-agent.ts): the
// candidates it found for a request, each a short name (what becomes the item's text), a one-line
// reason and the page showing it exists and matches.

/** Characters in a candidate's name at most (it becomes an item's text). */
export const MAX_CANDIDATE_NAME = 200;
/** Characters in a candidate's reason at most; a longer one is cut. */
export const MAX_CANDIDATE_REASON = 500;
/** Candidates in one result at most; more is refused rather than trusted. */
export const MAX_CANDIDATES = 50;

export interface Candidate {
    name: string;
    reason: string;
    source_url: string;
}

export interface DiscoveryResult {
    candidates: Candidate[];
}

export type DiscoveryParseResult = { ok: true; value: DiscoveryResult } | { ok: false; error: string };

export const DISCOVERY_RESULT_SCHEMA = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'DiscoveryResult',
    type: 'object',
    additionalProperties: false,
    required: ['candidates'],
    properties: {
        candidates: {
            type: 'array',
            description: 'The candidates found, best first. Empty when none could be confirmed.',
            maxItems: MAX_CANDIDATES,
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'reason', 'source_url'],
                properties: {
                    name: {
                        type: 'string',
                        maxLength: MAX_CANDIDATE_NAME,
                        description:
                            'A short name that identifies the candidate on its own (e.g. maker and model).'
                    },
                    reason: { type: 'string', description: 'One line: why it matches the request.' },
                    source_url: {
                        type: 'string',
                        format: 'uri',
                        description: 'The http(s) URL of a page you read that shows it exists and matches.'
                    }
                }
            }
        }
    }
} as const;

/** Whitespace runs as one space, trimmed. */
function oneLine(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/** Checks a parsed value against the finder's result format. Unknown keys are dropped. */
export function validateDiscoveryResult(value: unknown): DiscoveryParseResult {
    if (!isPlainObject(value)) return { ok: false, error: 'the result is not a JSON object' };
    if (!Array.isArray(value.candidates)) return { ok: false, error: '"candidates" must be an array' };
    if (value.candidates.length > MAX_CANDIDATES) {
        return { ok: false, error: `more than ${MAX_CANDIDATES} candidates` };
    }
    const candidates: Candidate[] = [];
    for (const [i, candidate] of value.candidates.entries()) {
        const at = `candidates[${i}]`;
        if (!isPlainObject(candidate)) return { ok: false, error: `${at} must be an object` };
        for (const field of ['name', 'reason', 'source_url'] as const) {
            if (typeof candidate[field] !== 'string') {
                return { ok: false, error: `${at}.${field} must be a string` };
            }
        }
        const name = oneLine(candidate.name as string);
        const reason = oneLine(candidate.reason as string);
        const source_url = (candidate.source_url as string).trim();
        if (name === '') return { ok: false, error: `${at}.name is empty` };
        if (name.length > MAX_CANDIDATE_NAME) {
            return { ok: false, error: `${at}.name is longer than ${MAX_CANDIDATE_NAME} characters` };
        }
        if (!isHttpUrl(source_url)) return { ok: false, error: `${at}.source_url is not an http(s) URL` };
        const cut = reason.length > MAX_CANDIDATE_REASON;
        candidates.push({
            name,
            reason: cut ? reason.slice(0, MAX_CANDIDATE_REASON - 1) + '…' : reason,
            source_url
        });
    }
    return { ok: true, value: { candidates } };
}

/** Pulls the last JSON object out of the finder's final message and validates it. */
export function parseDiscoveryResult(text: string): DiscoveryParseResult {
    return parseLast(text, validateDiscoveryResult);
}
