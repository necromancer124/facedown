// Where the master key lives: in the user's home folder, never in the project.
//
//   ~/.facedown/keys/<vault id>.key
//
// How the key is protected depends on the system:
//
//  - Windows: the key is wrapped with DPAPI (tied to the Windows user account),
//    so a copy of the file is useless on another machine or account.
//  - macOS: the key is kept in the login Keychain; the file only says so.
//  - Linux: the key is kept in the Secret Service keyring (GNOME Keyring,
//    KWallet, KeePassXC) through `secret-tool` when one is running; the file
//    only says so. Without a keyring (a server, a container) it falls back to
//    a file readable only by the owner (mode 0600).
//
// FACEDOWN_NO_DPAPI=1 (Windows) and FACEDOWN_NO_KEYCHAIN=1 (macOS, Linux) use
// the plain 0600 file instead, for tests and for machines without a keyring.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The Keychain service / Secret Service attribute that groups facedown's keys. */
export const KEYCHAIN_SERVICE = 'facedown';

export function homeDir() {
  return process.env.FACEDOWN_HOME || path.join(os.homedir(), '.facedown');
}

function keyPath(vaultId) {
  return path.join(homeDir(), 'keys', `${vaultId}.key`);
}

function useDpapi() {
  return process.platform === 'win32' && process.env.FACEDOWN_NO_DPAPI !== '1';
}

function useOsKeyring() {
  return (process.platform === 'darwin' || process.platform === 'linux') && process.env.FACEDOWN_NO_KEYCHAIN !== '1';
}

// Vault ids are base64url. Anything else (a hand-edited file) never reaches a
// keychain command, so it can't smuggle in options or quotes.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function dpapi(mode, base64In) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$out = [System.Security.Cryptography.ProtectedData]::${mode}($in, $null, $scope)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { input: base64In, encoding: 'utf8', windowsHide: true }
  );
  if (res.error || res.status !== 0 || !res.stdout) {
    throw new Error(`Windows key protection (DPAPI ${mode}) failed`);
  }
  return res.stdout.trim();
}

// ---- macOS Keychain (/usr/bin/security) ----

const SECURITY = '/usr/bin/security';

function keychainStore(vaultId, b64) {
  // `security -i` reads its command from stdin, so the key never appears in
  // a process's arguments (where `ps` could read it). The id and the base64
  // value hold no quotes or spaces, so plain double quotes are safe.
  const label = `facedown vault ${vaultId}`;
  const cmd = `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${vaultId}" -l "${label}" -w "${b64}"\n`;
  const res = spawnSync(SECURITY, ['-i'], { input: cmd, encoding: 'utf8', timeout: 60_000 });
  // `security -i` exits 0 even when a command fails; read it back to be sure.
  if (res.error || res.status !== 0 || keychainLoad(vaultId) !== b64) {
    throw new Error(
      'could not save the key in the macOS Keychain (is the login keychain locked? over SSH, run ' +
        '"security unlock-keychain" first). Set FACEDOWN_NO_KEYCHAIN=1 to keep it in a 0600 file instead.'
    );
  }
}

function keychainLoad(vaultId) {
  const res = spawnSync(SECURITY, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', vaultId, '-w'], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error || res.status !== 0) return undefined;
  return res.stdout.trim();
}

// ---- Linux Secret Service (secret-tool, from libsecret) ----

function secretToolStore(vaultId, b64) {
  const res = spawnSync(
    'secret-tool',
    ['store', '--label', `facedown vault ${vaultId}`, 'service', KEYCHAIN_SERVICE, 'vault', vaultId],
    { input: b64, encoding: 'utf8', timeout: 60_000 }
  );
  return !res.error && res.status === 0 && secretToolLoad(vaultId) === b64;
}

function secretToolLoad(vaultId) {
  const res = spawnSync('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'vault', vaultId], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error || res.status !== 0) return undefined;
  return res.stdout.trim();
}

/** How a new key would be protected on this computer, for `doctor`. */
export function keyProtection() {
  if (useDpapi()) return { kind: 'dpapi', text: 'locked to your Windows account (DPAPI)' };
  if (process.platform === 'darwin' && useOsKeyring()) return { kind: 'keychain', text: 'kept in the macOS Keychain' };
  if (process.platform === 'linux' && useOsKeyring() && secretServiceAvailable()) {
    return { kind: 'secret-service', text: 'kept in your keyring (Secret Service)' };
  }
  return { kind: 'raw', text: 'kept in a file only your user can read (0600)' };
}

let secretServiceCache;
/** True when secret-tool is installed and a keyring answers. */
export function secretServiceAvailable() {
  if (secretServiceCache !== undefined) return secretServiceCache;
  const res = spawnSync('secret-tool', ['search', 'service', `${KEYCHAIN_SERVICE}-probe`], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  // Exit 0 (found) or 1 (nothing found) both mean a keyring answered.
  secretServiceCache = !res.error && (res.status === 0 || res.status === 1) && !/not provided|cannot|error/i.test(res.stderr || '');
  return secretServiceCache;
}

function writeKeyFile(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, body + '\n', { mode: 0o600 });
}

export function saveKey(vaultId, key) {
  const file = keyPath(vaultId);
  const b64 = key.toString('base64');
  let body = `raw:${b64}`;
  if (useDpapi()) {
    body = `dpapi:${dpapi('Protect', b64)}`;
  } else if (useOsKeyring() && SAFE_ID.test(vaultId)) {
    if (process.platform === 'darwin') {
      keychainStore(vaultId, b64);
      body = 'keychain:';
    } else if (secretServiceAvailable() && secretToolStore(vaultId, b64)) {
      body = 'secret-service:';
    }
  }
  writeKeyFile(file, body);
}

/** Where keys were kept before the project was renamed from blind-env. */
function legacyKeyPath(vaultId) {
  return path.join(os.homedir(), '.blind-env', 'keys', `${vaultId}.key`);
}

export function loadKey(vaultId) {
  const file = keyPath(vaultId);
  let body;
  try {
    body = fs.readFileSync(file, 'utf8').trim();
  } catch {
    // A vault made by blind-env: its key is still in ~/.blind-env. Copy it to
    // the new place (the file is already protected, so a plain copy is fine).
    if (!process.env.FACEDOWN_HOME) {
      try {
        body = fs.readFileSync(legacyKeyPath(vaultId), 'utf8').trim();
        writeKeyFile(file, body);
      } catch {
        body = undefined;
      }
    }
  }
  if (body === undefined) {
    throw new Error(
      `no key for this vault on this computer (looked in ${file}). ` +
        'The vault was made on another computer or account. Move it with "facedown export" there and ' +
        '"facedown import" here, or delete it and add the secrets again with "facedown set NAME".'
    );
  }
  const sep = body.indexOf(':');
  const kind = body.slice(0, sep);
  const data = body.slice(sep + 1);
  let b64;
  if (kind === 'dpapi') {
    b64 = dpapi('Unprotect', data);
  } else if (kind === 'raw') {
    b64 = data;
  } else if (kind === 'keychain') {
    b64 = SAFE_ID.test(vaultId) ? keychainLoad(vaultId) : undefined;
    if (!b64) {
      throw new Error(
        `the key for this vault is not in the macOS Keychain (or the keychain is locked). ${file} says it is ` +
          'there. Over SSH, run "security unlock-keychain" first.'
      );
    }
  } else if (kind === 'secret-service') {
    b64 = SAFE_ID.test(vaultId) ? secretToolLoad(vaultId) : undefined;
    if (!b64) {
      throw new Error(
        `the key for this vault is not in your keyring, or the keyring is locked or not running. ${file} says ` +
          'it is there. Unlock your keyring (log in to the desktop) and try again.'
      );
    }
  } else {
    throw new Error(`unrecognized key file: ${file}`);
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error(`damaged key file: ${file}`);
  return key;
}

/** Removes a key from the OS keychain, if it is there (tests and cleanup). */
export function forgetKeychainKey(vaultId) {
  if (!SAFE_ID.test(vaultId)) return;
  if (process.platform === 'darwin') {
    spawnSync(SECURITY, ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', vaultId], { timeout: 15_000 });
  } else if (process.platform === 'linux') {
    spawnSync('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'vault', vaultId], { timeout: 15_000 });
  }
}
