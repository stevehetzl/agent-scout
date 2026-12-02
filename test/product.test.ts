import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STEPS, TAGLINE } from '../lib/product.ts';

test('the tagline matches the repo description', () => {
    assert.match(TAGLINE, /^AI research on autopilot/);
});

test('the steps end with the findings', () => {
    assert.ok(STEPS.length > 0);
    assert.match(STEPS[STEPS.length - 1], /findings/);
});
