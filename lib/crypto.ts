import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Encrypting the secrets a user gives the app (their InvokeDB API key, their InvokeDB webhook's
// signing secret) before they're stored: AES-256-GCM with DOCKET_ENCRYPTION_KEY (32 random bytes,
// base64) and a random 12-byte IV per value. A stored value is `v1.<iv>.<tag>.<ciphertext>`, each
// part base64url. Errors never contain the key or the plaintext.

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class EncryptionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'EncryptionError';
    }
}

/** The 32-byte key from DOCKET_ENCRYPTION_KEY (base64 or base64url); throws if it isn't one. */
export function encryption_key(value: string | undefined = process.env.DOCKET_ENCRYPTION_KEY): Buffer {
    const text = value?.trim() ?? '';
    if (!text) throw new EncryptionError('DOCKET_ENCRYPTION_KEY is not set');
    const key = Buffer.from(text, /[-_]/.test(text) ? 'base64url' : 'base64');
    if (key.length !== 32) {
        throw new EncryptionError('DOCKET_ENCRYPTION_KEY must be 32 bytes, base64 (openssl rand -base64 32)');
    }
    return key;
}

/** `plaintext` encrypted with `key` (default: DOCKET_ENCRYPTION_KEY), a new IV every time. */
export function encrypt(plaintext: string, key: Buffer = encryption_key()): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv, tag, ciphertext].map(p => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** A value from encrypt() decrypted; throws if it was changed, is malformed or the key differs. */
export function decrypt(stored: string, key: Buffer = encryption_key()): string {
    const parts = stored.split('.');
    if (parts.length !== 4 || parts[0] !== VERSION) {
        throw new EncryptionError('not an encrypted value');
    }
    const [iv, tag, ciphertext] = parts.slice(1).map(p => Buffer.from(p, 'base64url'));
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new EncryptionError('not an encrypted value');
    }
    try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    } catch {
        throw new EncryptionError('could not decrypt the value (changed, or another key)');
    }
}
