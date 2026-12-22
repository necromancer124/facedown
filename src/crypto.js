// AES-256-GCM with a random 96-bit nonce per value.
//
// The vault id, the key name and (since v2) the key's allowed hosts are bound
// in as additional data. So a ciphertext cannot be copied onto another name or
// into another vault, and editing the "# @allow" line by hand makes the value
// impossible to decrypt: only facedown can change which sites a key may go to.
// A key limited to approved commands uses v3, which binds those in as well.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export const SEALED_V1 = 'enc:v1:';
export const SEALED_V2 = 'enc:v2:';
export const SEALED_V3 = 'enc:v3:';

const NONCE_LEN = 12;
const TAG_LEN = 16;

export function newMasterKey() {
  return randomBytes(32);
}

export function newVaultId() {
  return randomBytes(9).toString('base64url');
}

/** v1 values were sealed before allowed hosts were protected. */
export function isLegacy(sealed) {
  return sealed.startsWith(SEALED_V1);
}

/** Was this value sealed together with a list of approved commands? */
export function hasSealedCommands(sealed) {
  return sealed.startsWith(SEALED_V3);
}

function aad(sealedPrefix, vaultId, name, allow, commands) {
  if (sealedPrefix === SEALED_V1) return Buffer.from(`blind-env:v1:${vaultId}:${name}`, 'utf8');
  if (sealedPrefix === SEALED_V3) {
    return Buffer.from(`blind-env:v3:${vaultId}:${name}:${JSON.stringify([[...allow].sort(), commands])}`, 'utf8');
  }
  const hosts = [...allow].sort().join(',');
  return Buffer.from(`blind-env:v2:${vaultId}:${name}:${hosts}`, 'utf8');
}

/** `commands`: null means any command may use the key (v2, which every facedown since 0.2 can open). */
export function seal(masterKey, vaultId, name, plaintext, allow = [], commands = null) {
  const prefix = commands === null ? SEALED_V2 : SEALED_V3;
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
  cipher.setAAD(aad(prefix, vaultId, name, allow, commands));
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return prefix + Buffer.concat([nonce, tag, ct]).toString('base64url');
}

export function open(masterKey, vaultId, name, sealed, allow = [], commands = null) {
  try {
    const prefix = sealed.slice(0, SEALED_V2.length);
    if (![SEALED_V1, SEALED_V2, SEALED_V3].includes(prefix)) throw new Error('unknown format');
    const raw = Buffer.from(sealed.slice(prefix.length), 'base64url');
    if (raw.length < NONCE_LEN + TAG_LEN) throw new Error('too short');
    const nonce = raw.subarray(0, NONCE_LEN);
    const tag = raw.subarray(NONCE_LEN, NONCE_LEN + TAG_LEN);
    const ct = raw.subarray(NONCE_LEN + TAG_LEN);
    const decipher = createDecipheriv('aes-256-gcm', masterKey, nonce);
    decipher.setAAD(aad(prefix, vaultId, name, allow, commands));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(
      `cannot decrypt ${name}: the vault file was changed by hand (for example its allowed hosts or commands), ` +
        'or this is not the key it was encrypted with'
    );
  }
}
