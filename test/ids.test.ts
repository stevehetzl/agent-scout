import assert from 'node:assert/strict';
import { test } from 'node:test';
import { is_row_id } from '../lib/ids.ts';

test('is_row_id takes 24 hex characters, in either case', () => {
    assert.equal(is_row_id('64b0f1c2d3e4f5a6b7c8d9e0'), true);
    assert.equal(is_row_id('64B0F1C2D3E4F5A6B7C8D9E0'), true);
    assert.equal(is_row_id('000000000000000000000000'), true);
});

test('is_row_id refuses anything else', () => {
    for (const id of [
        '',
        'abc',
        'x',
        '64b0f1c2d3e4f5a6b7c8d9e', // 23
        '64b0f1c2d3e4f5a6b7c8d9e0f', // 25
        '64b0f1c2d3e4f5a6b7c8d9eg', // not hex
        ' 64b0f1c2d3e4f5a6b7c8d9e0',
        '64b0f1c2d3e4f5a6b7c8d9e0\n',
        '64b0f1c2-3e4f5a6b7c8d9e0',
        null,
        undefined,
        42,
        { _id: '64b0f1c2d3e4f5a6b7c8d9e0' }
    ]) {
        assert.equal(is_row_id(id), false, JSON.stringify(id));
    }
});
