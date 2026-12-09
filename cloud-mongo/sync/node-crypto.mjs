import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { AuthError } from '../auth/errors.mjs';
function getMasterKey() {
    const raw = String(process.env.CLOUD_NODE_MASTER_KEY || '').trim();
    if (raw.length >= 32) {
        if (/^(.)\1+$/.test(raw) || raw.toLowerCase().includes('replace-with')) {
            throw new AuthError(500, 'ServerMisconfigured', 'CLOUD_NODE_MASTER_KEY must not be a placeholder or trivial value.');
        }
        return createHash('sha256').update(`vertexia-node-master-v1:${raw}`).digest();
    }
    if (process.env.NODE_ENV === 'test') {
        return createHash('sha256').update('vertexia-test-only-node-master-key-32-chars').digest();
    }
    throw new AuthError(500, 'ServerMisconfigured', 'Dedicated CLOUD_NODE_MASTER_KEY (>= 32 characters) must be configured.');
}
export function generatePerNodeSecret() {
    return randomBytes(32).toString('hex');
}
export function encryptNodeSecret(plaintextSecret) {
    const key = getMasterKey();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
}
export function decryptNodeSecret(encoded) {
    const parts = String(encoded || '').split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
        throw new AuthError(500, 'NodeCredentialCorrupt', 'Stored node credential format is invalid.');
    }
    const key = getMasterKey();
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
