import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Tests never write to the real macOS Keychain or Linux keyring (the keystore
// test turns it on for one round trip and cleans up).
process.env.FACEDOWN_NO_KEYCHAIN ??= '1';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-home-'));
process.env.FACEDOWN_HOME = home;
delete process.env.FACEDOWN_FILE;

const { newMasterKey, open, seal } = await import('../src/crypto.js');
const { parseVault, serializeVault } = await import('../src/format.js');
const { forgetKeychainKey, keyProtection, loadKey, saveKey } = await import('../src/keystore.js');
const { createRedactor } = await import('../src/redact.js');
const { Vault, hostAllowed } = await import('../src/vault.js');

const tmpProject = () => fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-proj-'));

test('crypto: round trip, and a new nonce every time', () => {
  const key = newMasterKey();
  const a = seal(key, 'v1', 'TOKEN', 'hunter2-ünï');
  const b = seal(key, 'v1', 'TOKEN', 'hunter2-ünï');
  assert.notEqual(a, b);
  assert.ok(!a.includes('hunter2'));
  assert.equal(open(key, 'v1', 'TOKEN', a), 'hunter2-ünï');
});

test('crypto: allowed hosts are part of the seal; v1 values still open', async () => {
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const key = newMasterKey();
  const sealed = seal(key, 'v1', 'TOKEN', 'hunter2-long', ['a.com', 'b.com']);
  assert.ok(sealed.startsWith('enc:v2:'));
  assert.equal(open(key, 'v1', 'TOKEN', sealed, ['b.com', 'a.com']), 'hunter2-long'); // order does not matter
  assert.throws(() => open(key, 'v1', 'TOKEN', sealed, ['a.com', 'b.com', 'evil.com']), /changed by hand/);
  assert.throws(() => open(key, 'v1', 'TOKEN', sealed, []), /changed by hand/);

  // A value written by the older v1 format (no hosts in the seal).
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(Buffer.from('blind-env:v1:v1:TOKEN'));
  const ct = Buffer.concat([c.update('old-value-123'), c.final()]);
  const legacy = 'enc:v1:' + Buffer.concat([nonce, c.getAuthTag(), ct]).toString('base64url');
  assert.equal(open(key, 'v1', 'TOKEN', legacy, ['anything.com']), 'old-value-123');
});

test('crypto: rejects tampering, the wrong key, and a value moved to another name', () => {
  const key = newMasterKey();
  const sealed = seal(key, 'v1', 'TOKEN', 'hunter2');
  // Change one character in the middle of the ciphertext into a different one.
  // (This used to check the wrong character, so about 1 run in 64 changed nothing.)
  const at = Math.floor(sealed.length * 0.75);
  const flipped = sealed.slice(0, at) + (sealed[at] === 'A' ? 'B' : 'A') + sealed.slice(at + 1);
  assert.notEqual(flipped, sealed);
  assert.throws(() => open(key, 'v1', 'TOKEN', flipped), /cannot decrypt/);
  assert.throws(() => open(newMasterKey(), 'v1', 'TOKEN', sealed), /cannot decrypt/);
  assert.throws(() => open(key, 'v1', 'OTHER', sealed), /cannot decrypt/);
  assert.throws(() => open(key, 'v2', 'TOKEN', sealed), /cannot decrypt/);
});

test('format: round trip keeps names, notes, hosts, end times and the last-set date', () => {
  const vault = {
    id: 'abc123',
    entries: new Map([
      [
        'A_KEY',
        { name: 'A_KEY', sealed: 'enc:v1:AAAA', description: 'first key', allow: ['a.com', '*.b.com', 'c.com@1999999999'], commands: null, setAt: '2026-11-25T10:00:00Z' },
      ],
      ['B_KEY', { name: 'B_KEY', sealed: 'enc:v1:BBBB', description: '', allow: [], commands: null, setAt: null }],
    ]),
  };
  const again = parseVault(serializeVault(vault));
  assert.equal(again.id, 'abc123');
  assert.deepEqual([...again.entries.values()], [...vault.entries.values()]);
});

test('format: a plain-text value is refused and not echoed', () => {
  const text = '# facedown vault v1 id=abc\nTOKEN=hunter2\n';
  assert.throws(
    () => parseVault(text),
    (err) => /not encrypted/.test(err.message) && !err.message.includes('hunter2')
  );
});

test('keystore: the key survives a save and load, and is not stored in the clear on Windows', () => {
  const key = newMasterKey();
  saveKey('unit-test-vault', key);
  assert.deepEqual(loadKey('unit-test-vault'), key);
  const onDisk = fs.readFileSync(path.join(home, 'keys', 'unit-test-vault.key'), 'utf8');
  if (process.platform === 'win32') {
    assert.ok(onDisk.startsWith('dpapi:'));
    assert.ok(!onDisk.includes(key.toString('base64')));
  }
  assert.throws(() => loadKey('never-created'), /no key for this vault/);
});

test('keystore: on macOS the key goes to the Keychain, on Linux to the keyring when one runs', () => {
  const saved = process.env.FACEDOWN_NO_KEYCHAIN;
  delete process.env.FACEDOWN_NO_KEYCHAIN;
  const id = `unitTest${Date.now()}`;
  try {
    const key = newMasterKey();
    saveKey(id, key);
    assert.deepEqual(loadKey(id), key);
    const onDisk = fs.readFileSync(path.join(home, 'keys', `${id}.key`), 'utf8');
    const kind = keyProtection().kind;
    if (process.platform === 'darwin') assert.equal(kind, 'keychain');
    if (kind === 'keychain' || kind === 'secret-service') {
      assert.equal(onDisk.trim(), `${kind}:`);
      // The file alone is useless: without the keychain entry there is no key.
      forgetKeychainKey(id);
      assert.throws(() => loadKey(id), /not in/);
    }
    assert.ok(!onDisk.includes(key.toString('base64')) || kind === 'raw');
  } finally {
    forgetKeychainKey(id);
    if (saved === undefined) delete process.env.FACEDOWN_NO_KEYCHAIN;
    else process.env.FACEDOWN_NO_KEYCHAIN = saved;
  }
});

test('vault: set, list, reveal, remove; the file never contains the value', () => {
  const dir = tmpProject();
  const vault = Vault.init(dir);
  vault.set('DB_PASSWORD', 'correct horse battery', { description: 'local db', allow: ['localhost'] });
  vault.set('API_KEY', 'sk-live-12345');

  const text = fs.readFileSync(path.join(dir, '.env.facedown'), 'utf8');
  assert.ok(text.includes('DB_PASSWORD=enc:v2:'));
  assert.ok(text.includes('# @desc local db'));
  assert.ok(!text.includes('correct horse'));
  assert.ok(!text.includes('sk-live'));

  const reloaded = Vault.open(dir);
  const listed = reloaded.list();
  assert.deepEqual(
    listed.map(({ set, ...rest }) => rest),
    [
      { name: 'DB_PASSWORD', description: 'local db', allow: ['localhost'], temporary: {}, commands: null },
      { name: 'API_KEY', description: '', allow: [], temporary: {}, commands: null },
    ]
  );
  for (const k of listed) assert.ok(Math.abs(Date.now() - Date.parse(k.set)) < 60_000, 'the last-set date is recorded');
  assert.deepEqual(reloaded.reveal(), { DB_PASSWORD: 'correct horse battery', API_KEY: 'sk-live-12345' });

  // Replacing a value keeps its note and hosts.
  reloaded.set('DB_PASSWORD', 'new-password');
  assert.equal(Vault.open(dir).list()[0].description, 'local db');

  reloaded.remove('API_KEY');
  assert.equal(Vault.open(dir).has('API_KEY'), false);
  assert.throws(() => reloaded.set('bad name', 'x'), /invalid key name/);
  assert.throws(() => reloaded.set('EMPTY', ''), /empty/);
});

test('vault: fingerprints are stable per key but differ between keys with the same value', () => {
  const vault = Vault.init(tmpProject());
  vault.set('A_KEY', 'same-value-123');
  vault.set('B_KEY', 'same-value-123');
  const a = vault.inspect('A_KEY').fingerprint;
  assert.notEqual(a, vault.inspect('B_KEY').fingerprint);
  assert.equal(Vault.open(path.dirname(vault.file)).inspect('A_KEY').fingerprint, a);
  vault.set('A_KEY', 'other-value-456');
  assert.notEqual(vault.inspect('A_KEY').fingerprint, a);
});

test('password window text points out newly added sites', async () => {
  const { describeKeyForPrompt } = await import('../src/prompt.js');
  const text = describeKeyForPrompt({ allow: ['a.com', 'evil.com'], previousAllow: ['a.com'], replacing: true });
  assert.match(text, /NEW: evil\.com/);
  assert.ok(!/NEW: a\.com/.test(text));
  assert.ok(!/NEW/.test(describeKeyForPrompt({ allow: ['a.com'], previousAllow: ['a.com'], replacing: true })));
});

test('vault: two processes saving at the same time never lose a change', async () => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const dir = tmpProject();
  Vault.init(dir).set('EXISTING', 'existing-value-123');

  // Each writer is a separate process that saves 40 keys of its own as fast
  // as it can, while the other one does the same.
  const writer = path.join(dir, 'writer.mjs');
  fs.writeFileSync(
    writer,
    `const { Vault } = await import(${JSON.stringify(pathToFileURL(path.resolve('src/vault.js')).href)});
const [dir, prefix] = process.argv.slice(2);
const vault = Vault.open(dir);
for (let i = 0; i < 40; i++) vault.set(prefix + i, 'value-for-' + prefix + i);
if (vault.has('EXISTING')) vault.setAllow('EXISTING', ['host-' + prefix.toLowerCase().replace(/_/g, '') + '.test']);
`
  );
  const run = (prefix) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [writer, dir, prefix], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${prefix} failed: ${err}`))));
    });
  await Promise.all([run('A_'), run('B_')]);

  const vault = Vault.open(dir);
  for (const prefix of ['A_', 'B_']) {
    for (let i = 0; i < 40; i++) assert.ok(vault.has(prefix + i), `${prefix}${i} was lost`);
  }
  assert.equal(vault.reveal(['EXISTING']).EXISTING, 'existing-value-123');
  assert.equal(vault.reveal(['B_39']).B_39, 'value-for-B_39');
  assert.equal(fs.existsSync(vault.file + '.lock'), false, 'the lock file is removed after saving');
});

test('vault: a lock left behind by a crashed process is cleaned up', () => {
  const dir = tmpProject();
  const vault = Vault.init(dir);
  const lock = vault.file + '.lock';
  // A process id that is not running.
  let dead = 4_000_000;
  for (;;) {
    try {
      process.kill(dead, 0);
      dead++;
    } catch (err) {
      if (err.code === 'ESRCH') break;
      dead++;
    }
  }
  fs.writeFileSync(lock, `${dead}\n`);
  vault.set('AFTER_CRASH', 'saved-after-crash');
  assert.ok(Vault.open(dir).has('AFTER_CRASH'));
  assert.equal(fs.existsSync(lock), false);

  // An old lock with no readable owner counts as stale too.
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, old, old);
  vault.remove('AFTER_CRASH');
  assert.equal(Vault.open(dir).has('AFTER_CRASH'), false);
});

test('vault: found from a sub-folder', () => {
  const dir = tmpProject();
  Vault.init(dir);
  const sub = path.join(dir, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(Vault.find(sub), path.join(dir, '.env.facedown'));
});

test('hostAllowed: exact, wildcard, and nothing by default', () => {
  assert.equal(hostAllowed([], 'github.com'), false);
  assert.equal(hostAllowed(['github.com'], 'github.com'), true);
  assert.equal(hostAllowed(['github.com'], 'GitHub.com'), true);
  assert.equal(hostAllowed(['github.com'], 'api.github.com'), false);
  assert.equal(hostAllowed(['github.com'], 'github.com.evil.site'), false);
  assert.equal(hostAllowed(['github.com'], 'evilgithub.com'), false);
  assert.equal(hostAllowed(['*.github.com'], 'api.github.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'github.com'), false);
  assert.equal(hostAllowed(['*.github.com'], 'evilgithub.com'), false);
});

test('redact: plain value and common encodings', () => {
  const secret = 'p@ss word/+1';
  const r = createRedactor({ PW: secret });
  const b64 = Buffer.from(secret).toString('base64');
  const hex = Buffer.from(secret).toString('hex');
  const out = r.all(`a ${secret} b ${b64} c ${hex} d ${encodeURIComponent(secret)} e`);
  assert.equal(out, 'a ***PW*** b ***PW:base64*** c ***PW:hex*** d ***PW:url-encoded*** e');
});

test('redact: URL encodings from different languages (space as +, lower-case hex, Python)', () => {
  const secret = `abc/def+"q" \path 1234567890~*!'()`;
  const r = createRedactor({ K: secret });
  const forms = [
    new URLSearchParams({ k: secret }).toString().slice(2),
    encodeURIComponent(secret),
    encodeURIComponent(secret).toLowerCase(),
    encodeURIComponent(secret).replace(/%20/g, '+'),
    encodeURIComponent(secret).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
  ];
  for (const f of forms) {
    assert.equal(r.all(`x=${f}&y=1`), 'x=***K:url-encoded***&y=1', f);
  }
});

test('redact: a secret split across chunks, at every possible split point', () => {
  const secret = 'sk-live-ABCDEFGH';
  const text = `start ${secret} middle ${secret}${secret} end`;
  const want = 'start ***KEY*** middle ***KEY******KEY*** end';
  for (let cut = 1; cut < text.length; cut++) {
    const r = createRedactor({ KEY: secret });
    const got = r.push(text.slice(0, cut)) + r.push(text.slice(cut)) + r.flush();
    assert.equal(got, want, `split at ${cut}`);
  }
  const r = createRedactor({ KEY: secret });
  let got = '';
  for (const ch of text) got += r.push(ch);
  assert.equal(got + r.flush(), want);
});

test('redact: several secrets, and the mask is never redacted again', () => {
  const r = createRedactor({ TOKEN: 'TOKEN_VALUE_1', NAME: 'TOKEN' });
  assert.equal(r.all('x TOKEN_VALUE_1 y TOKEN z'), 'x ***TOKEN*** y ***NAME*** z');
});

test('redact: a value inside a key name is not masked there (that would give it away)', () => {
  const r = createRedactor({ testCloadSesh: 'test' });
  assert.equal(r.all('echo $testCloadSesh'), 'echo $testCloadSesh');
  assert.equal(r.all('testCloadSesh=test'), 'testCloadSesh=***testCloadSesh***');
  assert.deepEqual(r.hits(), {});
  // Same rule on a stream split inside the name.
  const s = createRedactor({ testCloadSesh: 'test' });
  assert.equal(s.push('$testClo') + s.push('adSesh test') + s.flush(), '$testCloadSesh ***testCloadSesh***');
});

test('vault: values shorter than 8 characters are refused unless allowed', () => {
  const vault = Vault.init(tmpProject());
  assert.throws(() => vault.set('PIN', '1234'), (e) => e.code === 'SHORT_VALUE' && !e.message.includes('1234'));
  assert.equal(vault.has('PIN'), false);
  vault.set('PIN', '1234', { allowShort: true });
  assert.equal(vault.reveal(['PIN']).PIN, '1234');
});

test('redact stream: a pause in the middle of a secret does not let the first part out', async () => {
  const { createStreamRedactor } = await import('../src/redact.js');
  const secret = 'sk-live-ABCDEFGH1234';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let out = '';
  const s = createStreamRedactor({ KEY: secret }, (t) => (out += t), 10);
  s.write(Buffer.from('token: ' + secret.slice(0, 9)));
  await wait(50); // longer than the idle time
  assert.equal(out, 'token: ', 'the start of the secret must still be held back');
  s.write(Buffer.from(secret.slice(9) + ' done\n'));
  s.end();
  assert.equal(out, 'token: ***KEY*** done\n');

  // A prompt that is not the start of a secret is shown while the program waits.
  let shown = '';
  const p = createStreamRedactor({ KEY: secret }, (t) => (shown += t), 10);
  p.write(Buffer.from('Password: '));
  await wait(50);
  assert.equal(shown, 'Password: ');
  p.end();
});

test('redact: very short values are left alone', () => {
  assert.equal(createRedactor({ PIN: 'abc' }).all('abc abcabc'), 'abc abcabc');
});

test('export/import: round trip keeps values, notes and allowed sites; the file has no plain value', async () => {
  const { decryptExport, encryptExport } = await import('../src/transfer.js');
  const from = Vault.init(tmpProject());
  from.set('GITHUB_TOKEN', 'ghp-export-test-value-1', { description: 'github api', allow: ['api.github.com'] });
  from.set('DB_PASSWORD', 'db-export-test-value-2');
  const text = encryptExport(from.exportEntries(), 'correct horse battery staple');
  assert.ok(!text.includes('export-test-value'));
  assert.ok(!text.includes('GITHUB_TOKEN'), 'names are encrypted too');
  assert.equal(JSON.parse(text).kdf.N, 2 ** 17);

  const to = Vault.init(tmpProject());
  to.importEntries(decryptExport(text, 'correct horse battery staple'));
  const reloaded = Vault.open(path.dirname(to.file));
  assert.notEqual(reloaded.id, from.id, 'a new vault with its own key');
  assert.deepEqual(reloaded.list(), from.list());
  assert.deepEqual(reloaded.reveal(), from.reveal());
  assert.ok(!fs.readFileSync(to.file, 'utf8').includes('export-test-value'));
});

test('export/import: wrong passphrase, short passphrase, clashes and damaged files write nothing', async () => {
  const { decryptExport, encryptExport } = await import('../src/transfer.js');
  const fast = { name: 'scrypt', N: 2 ** 14, r: 8, p: 1 };
  const from = Vault.init(tmpProject());
  from.set('SHARED_NAME', 'value-from-export-1');
  from.set('ONLY_IN_EXPORT', 'value-from-export-2');
  assert.throws(() => encryptExport(from.exportEntries(), 'too-short'), /at least 12/);
  const text = encryptExport(from.exportEntries(), 'a long passphrase here', fast);

  assert.throws(() => decryptExport(text, 'a long passphrase HERE'), /wrong passphrase/);
  assert.throws(() => decryptExport('{"format":"other"}', 'x'), /not a facedown export/);
  assert.throws(() => decryptExport('not json', 'x'), /not a facedown export/);
  // Settings from the file are bounded: a huge N would hang or eat memory.
  const huge = JSON.parse(text);
  huge.kdf.N = 2 ** 30;
  assert.throws(() => decryptExport(JSON.stringify(huge), 'a long passphrase here'), /damaged/);
  const flipped = JSON.parse(text);
  flipped.data = Buffer.from(Buffer.from(flipped.data, 'base64').map((b, i) => (i === 3 ? b ^ 1 : b))).toString('base64');
  assert.throws(() => decryptExport(JSON.stringify(flipped), 'a long passphrase here'), /wrong passphrase, or the export file is damaged/);

  // All or nothing: one clashing name and nothing is imported.
  const to = Vault.init(tmpProject());
  to.set('SHARED_NAME', 'value-already-here');
  const before = fs.readFileSync(to.file, 'utf8');
  assert.throws(() => to.importEntries(decryptExport(text, 'a long passphrase here')), /already has SHARED_NAME\. Nothing was imported/);
  assert.equal(fs.readFileSync(to.file, 'utf8'), before);
  assert.equal(Vault.open(path.dirname(to.file)).reveal(['SHARED_NAME']).SHARED_NAME, 'value-already-here');
});

test('redact: two overlapping secrets are both hidden (found by the fuzz test)', () => {
  // KEY_B ends with the first letters of KEY_A. Printing the start of KEY_B
  // and then KEY_A used to hide KEY_B and show most of KEY_A.
  const a = '#%B7~QhR6M:&B9RJ[WP4T2j';
  const b = 'Ydyo4XN' + a.slice(0, 6);
  const secrets = { KEY_A: a, KEY_B: b };
  const out = createRedactor(secrets).all('x ' + b.slice(0, 7) + a + ' y');
  assert.ok(!out.includes('hR6M'), out);
  assert.equal(out, 'x ***KEY_B******KEY_A*** y');
  // Chunk by chunk, the same.
  const red = createRedactor(secrets);
  let chunked = '';
  for (const ch of 'x ' + b.slice(0, 7) + a + ' y') chunked += red.push(ch);
  assert.equal(chunked + red.flush(), out);
});

test('redact stream: a hidden secret followed by a prompt is shown while the program waits', async () => {
  const { createStreamRedactor } = await import('../src/redact.js');
  const secret = 'sk-live-ABCDEFGH1234';
  let out = '';
  const s = createStreamRedactor({ KEY: secret }, (t) => (out += t), 10);
  s.write(Buffer.from(`using ${secret}\nContinue? `));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(out, 'using ***KEY***\nContinue? ');
  s.end();
});

test('run_with_secrets output: stderr between two parts of a secret, and a character cut between chunks', async () => {
  const { runCaptured } = await import('../src/run.js');
  const secret = 'sk-live-ABCDEFGH-12345678';
  const unicode = 'pässwörd-שלום-éèê-12345';
  const node = JSON.stringify(process.execPath);

  // stdout, then a line on stderr, then the rest on stdout.
  let r = await runCaptured(
    `${node} -e "const v=process.env.K;process.stdout.write(v.slice(0,12));setTimeout(()=>{console.error('note');setTimeout(()=>console.log(v.slice(12)),100)},100)"`,
    { K: secret }
  );
  assert.ok(!/ABCD|EFGH|1234/.test(r.output), r.output);
  assert.match(r.output, /\*\*\*K\*\*\*/);
  assert.match(r.output, /note/);

  // The 'ä' (two bytes) is cut between two writes.
  r = await runCaptured(
    `${node} -e "const b=Buffer.from(process.env.U);process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),100)"`,
    { U: unicode }
  );
  assert.equal(r.output, '***U***');
});

test('run_with_secrets output: cut off at the size limit never shows the start of a secret', async () => {
  const { runCaptured } = await import('../src/run.js');
  // A long secret and a short mask: the hidden output is much shorter than
  // what the program printed, so the cut-off point could land in what is shown.
  const secret = 'x'.repeat(10) + 'LONGSECRET'.repeat(9);
  const node = JSON.stringify(process.execPath);
  for (const offset of [0, 7, 33, 61]) {
    const r = await runCaptured(
      `${node} -e "process.stdout.write('-'.repeat(${offset}) + process.env.K.repeat(40))"`,
      { K: secret },
      { maxChars: 200 }
    );
    assert.equal(r.truncated, true);
    assert.ok(!r.output.includes('LONGSECRETLONG'), `offset ${offset}: ${r.output}`);
  }
});

test('redact: base64 of a longer text that contains the value (Bearer, HTTP Basic) is hidden', () => {
  const key = 'sk-proxy-test-1234567890';
  for (const prefix of ['', 'B', 'Be', 'Bearer ', 'user:']) {
    const encoded = Buffer.from(`${prefix}${key} and more`).toString('base64');
    const out = createRedactor({ KEY: key }).all(`echo: ${encoded}`);
    assert.match(out, /\*\*\*KEY:base64\*\*\*/, prefix);
    const left = Buffer.from(out.replace(/^echo: /, '').replace(/\*\*\*KEY:base64\*\*\*/g, ''), 'base64').toString('latin1');
    assert.ok(!left.includes(key.slice(4, 12)), `prefix "${prefix}": part of the key is still readable`);
  }
});

test('vault: temporary access ends by itself, and its end time cannot be extended by hand', () => {
  const dir = tmpProject();
  const vault = Vault.init(dir);
  vault.set('TEMP_KEY', 'temporary-access-value-1', { allow: ['always.example'] });
  // Allowed for 30 minutes; the permanent site stays permanent.
  const rules = vault.withTemporary('TEMP_KEY', ['for-now.example', 'always.example'], 30);
  assert.equal(rules.length, 2);
  assert.ok(rules.includes('always.example'));
  assert.match(rules.find((r) => r.startsWith('for-now')), /^for-now\.example@\d+$/);
  assert.deepEqual(vault.newHosts('TEMP_KEY', rules), [rules.find((r) => r.startsWith('for-now'))], 'only the new site needs a yes');
  vault.setAllow('TEMP_KEY', rules);
  let v = Vault.open(dir);
  assert.ok(hostAllowed(v.trustedAllow('TEMP_KEY'), 'for-now.example'));
  assert.ok(!hostAllowed(v.trustedAllow('TEMP_KEY'), 'for-now.example', Math.floor(Date.now() / 1000) + 31 * 60), 'gone after 30 minutes');
  assert.ok(hostAllowed(v.trustedAllow('TEMP_KEY'), 'always.example', Math.floor(Date.now() / 1000) + 31 * 60));
  assert.ok(v.list()[0].temporary['for-now.example']);

  // Moving the end time by hand breaks the key instead of extending access.
  const text = fs.readFileSync(v.file, 'utf8');
  fs.writeFileSync(v.file, text.replace(/for-now\.example@(\d+)/, (_m, t) => `for-now.example@${Number(t) + 86400}`));
  assert.throws(() => Vault.open(dir).reveal(['TEMP_KEY']), /cannot decrypt/);
  fs.writeFileSync(v.file, text);

  // An expired rule is dropped on the next change, and the key keeps working.
  v = Vault.open(dir);
  v.entries.get('TEMP_KEY'); // still decrypts
  assert.equal(v.reveal(['TEMP_KEY']).TEMP_KEY, 'temporary-access-value-1');
});
