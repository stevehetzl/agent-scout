import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractLastJsonObject, parseResearchResult, RESEARCH_RESULT_SCHEMA } from '../lib/findings.ts';

const valid = {
    summary: 'Acme makes anvils.',
    answers: { founded: 1949, hq: 'Phoenix, AZ', public: false, ceo: null },
    findings: [
        {
            claim: 'Acme was founded in 1949.',
            source_url: 'https://example.com/about',
            source_title: 'About Acme',
            quote: 'Founded in 1949, Acme {has} made anvils',
            confidence: 'high'
        }
    ]
};

function withFinding(patch: Record<string, unknown>) {
    return { ...valid, findings: [{ ...valid.findings[0], ...patch }] };
}

test('accepts a valid result after prose', () => {
    const text = `I searched {a few} sources and here is what I found.\n\n${JSON.stringify(valid, null, 2)}`;
    const result = parseResearchResult(text);
    assert.ok(result.ok, result.ok ? '' : result.error);
    assert.deepEqual(result.value, valid);
});

test('accepts a result in a code fence', () => {
    const result = parseResearchResult('Done.\n```json\n' + JSON.stringify(valid) + '\n```');
    assert.ok(result.ok);
});

test('takes the last JSON object when there are several', () => {
    const draft = { ...valid, summary: 'draft' };
    const result = parseResearchResult(`${JSON.stringify(draft)}\nFinal:\n${JSON.stringify(valid)}`);
    assert.ok(result.ok);
    assert.equal(result.value.summary, valid.summary);
});

test('drops unknown keys', () => {
    const result = parseResearchResult(JSON.stringify({ ...valid, extra: 1 }));
    assert.ok(result.ok);
    assert.equal('extra' in result.value, false);
});

test('rejects a message with no JSON object', () => {
    const result = parseResearchResult('I could not finish the research.');
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /no JSON object/);
});

test('rejects a missing field', () => {
    const { summary: _summary, ...noSummary } = valid;
    void _summary;
    const result = parseResearchResult(JSON.stringify(noSummary));
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /summary/);

    const { quote: _quote, ...noQuote } = valid.findings[0];
    void _quote;
    const result2 = parseResearchResult(JSON.stringify({ ...valid, findings: [noQuote] }));
    assert.equal(result2.ok, false);
    assert.match(result2.ok ? '' : result2.error, /findings\[0\]\.quote/);
});

test('rejects a bad URL', () => {
    for (const source_url of ['not a url', 'javascript:alert(1)', 'ftp://example.com/x', '']) {
        const result = parseResearchResult(JSON.stringify(withFinding({ source_url })));
        assert.equal(result.ok, false, source_url);
        assert.match(result.ok ? '' : result.error, /source_url/);
    }
});

test('rejects an unknown confidence', () => {
    const result = parseResearchResult(JSON.stringify(withFinding({ confidence: 'certain' })));
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /confidence/);
});

test('rejects an answer that is not a scalar', () => {
    const result = parseResearchResult(JSON.stringify({ ...valid, answers: { hq: { city: 'Phoenix' } } }));
    assert.equal(result.ok, false);
    assert.match(result.ok ? '' : result.error, /answers\["hq"\]/);
});

test('extractLastJsonObject skips braces inside strings and stray braces', () => {
    assert.deepEqual(extractLastJsonObject('a { b } {"x": "}{"} c'), { x: '}{' });
    assert.equal(extractLastJsonObject('{ not json'), undefined);
});

test('the schema requires every field and lists the confidence levels', () => {
    assert.deepEqual(RESEARCH_RESULT_SCHEMA.required, ['summary', 'answers', 'findings']);
    assert.deepEqual(RESEARCH_RESULT_SCHEMA.properties.findings.items.properties.confidence.enum, [
        'high',
        'medium',
        'low'
    ]);
});
