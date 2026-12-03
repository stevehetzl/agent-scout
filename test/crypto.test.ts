import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
// `server-only` resolves to its empty module here (the test script runs with react-server)
import { decrypt, encrypt, encryption_key, EncryptionError } from '../lib/crypto.ts';

const KEY = randomBytes(32);

test('a value encrypted comes back decrypted', () => {
    for (const plain of ['ik_live_abc123', '', 'ünïcödé ✓', 'x'.repeat(5000)]) {
        assert.equal(decrypt(encrypt(plain, KEY), KEY), plain);
    }
});

test('each encryption uses a new IV, and the plaintext is not in the stored value', () => {
    const a = encrypt('secret-key-value', KEY);
    const b = encrypt('secret-key-value', KEY);
    assert.notEqual(a, b);
    assert.notEqual(a.split('.')[1], b.split('.')[1]);
    assert.ok(!a.includes('secret-key-value'));
    assert.match(a, /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/);
});

test('a changed value, another key or a malformed value is refused', () => {
    const stored = encrypt('ik_live_abc123', KEY);
    const [v, iv, tag, ct] = stored.split('.');
    const flipped = Buffer.from(ct, 'base64url');
    flipped[0] ^= 1;
    assert.throws(() => decrypt([v, iv, tag, flipped.toString('base64url')].join('.'), KEY), EncryptionError);
    assert.throws(() => decrypt(stored, randomBytes(32)), EncryptionError);
    assert.throws(() => decrypt('ik_live_abc123', KEY), EncryptionError);
    assert.throws(() => decrypt('v2.' + stored.slice(3), KEY), EncryptionError);
    assert.throws(() => decrypt('', KEY), EncryptionError);
});

test('the key is 32 bytes of base64 or base64url, and an error never shows it', () => {
    const raw = randomBytes(32);
    assert.deepEqual(encryption_key(raw.toString('base64')), raw);
    assert.deepEqual(encryption_key(raw.toString('base64url')), raw);
    assert.throws(() => encryption_key(undefined), /not set/);
    assert.throws(() => encryption_key(''), /not set/);
    const short = randomBytes(16).toString('base64');
    assert.throws(
        () => encryption_key(short),
        (e: Error) => e instanceof EncryptionError && !e.message.includes(short)
    );
});
