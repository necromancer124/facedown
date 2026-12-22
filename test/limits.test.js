// Narrower keys: allowed sites with a path (#20), approved commands (#16),
// a key on standard input (#24), and checking a value without seeing it (#43).

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.FACEDOWN_NO_KEYCHAIN ??= '1';
process.env.FACEDOWN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-home-'));
process.env.FACEDOWN_NO_WINDOW = '1'; // anything that needs the user's OK is refused
process.env.FACEDOWN_NO_UPDATE_CHECK = '1';
for (const name of ['FACEDOWN_FILE', 'FACEDOWN_DIR', 'CLAUDE_PROJECT_DIR']) delete process.env[name];

const { normalizeCommands, normalizeHosts, parseVault } = await import('../src/format.js');
const { valueHints } = await import('../src/hints.js');
const { httpRequest } = await import('../src/http.js');
const { startSecretProxy } = await import('../src/proxy.js');
const { commandText } = await import('../src/run.js');
const { Vault, hostAllowed, siteAllowed } = await import('../src/vault.js');

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SECRET = 'sk-limits-0a1b2c3d4e5f';
const project = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-limits-')));

/** Run the real command line without blocking this process. */
function cli(cwd, args, input = '') {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** Call MCP tools one after another; returns their answers. */
async function mcp(cwd, calls) {
  const input = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name, arguments: args } })).join('\n');
  const { stdout } = await cli(cwd, ['mcp'], `${input}\n`);
  const replies = stdout.trim().split('\n').map((l) => JSON.parse(l));
  return calls.map((_, i) => replies.find((r) => r.id === i).result).map((r) => ({ text: r.content[0].text, isError: Boolean(r.isError) }));
}

let site;
let port;
let seen;
before(async () => {
  site = http.createServer((req, res) => {
    seen = { url: req.url, auth: req.headers.authorization };
    res.end('ok');
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  port = site.address().port;
});
after(() => site.close());

// ---- Sites with a path (#20) ----

test('path rules: one written form, and bad ones are refused', () => {
  assert.deepEqual(normalizeHosts(['API.GitHub.com/Repos/Me/', 'api.github.com/']), ['api.github.com/Repos/Me', 'api.github.com']);
  assert.deepEqual(normalizeHosts(['a.com/x/@1764000000']), ['a.com/x@1764000000']);
  for (const bad of ['https://a.com/x', 'a.com/x/../y', 'a.com/.', 'a.com//x', 'a.com/x?y', 'a.com/%2e', 'a.com/x y', 'a.com/x@me', 'a.com\\x', '/x']) {
    assert.throws(() => normalizeHosts([bad]), /invalid host/, bad);
  }
});

test('path rules: whole path parts only, and host-only rules work as before', () => {
  const allow = ['api.github.com/repos/me'];
  for (const ok of ['/repos/me', '/repos/me/', '/repos/me/app/issues', '/repos/me?q=/../x']) assert.ok(siteAllowed(allow, 'api.github.com', ok), ok);
  for (const no of ['/', '/repos', '/repos/me2', '/repos/Me', '/gists', '/x/repos/me']) assert.ok(!siteAllowed(allow, 'api.github.com', no), no);
  assert.ok(!siteAllowed(allow, 'evil.example', '/repos/me'));
  assert.ok(!siteAllowed(allow, 'api.github.com.', '/repos/me'), 'a trailing dot is another host name');
  assert.ok(hostAllowed(allow, 'api.github.com'));
  assert.ok(siteAllowed(['api.github.com'], 'api.github.com', '/anything/%2F..'));
  assert.ok(siteAllowed(['*.example.com/v1'], 'a.example.com', '/v1/x'));
  assert.ok(!siteAllowed(['*.example.com/v1'], 'example.com', '/v1/x'));
  assert.ok(!siteAllowed(['a.com/x@1000000000'], 'a.com', '/x'), 'an ended rule counts for nothing');
});

test('path rules: tricky paths never match', () => {
  for (const p of [
    '/repos/me/../../gists', '/repos/me/..', '/repos/me/./x', '/repos/me/%2e%2e/%2E%2E/gists', '/repos/me/..%2f..%2fgists',
    '/repos/me%2f..%2fx', '/repos/me/%5c..%5cx', '/repos/me\\..\\..\\gists', '/repos/me/%252e%252e/x', '/repos/me/..;/..;/gists', '/repos/me/%00',
  ]) {
    assert.ok(!siteAllowed(['a.com/repos/me'], 'a.com', p), p);
  }
});

test('path rules: http_request sends the key under the path only', async () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('TOKEN', SECRET, { allow: ['127.0.0.1/repos/me'] });
  const go = (p) => httpRequest(vault, { url: `http://127.0.0.1:${port}${p}`, headers: { authorization: 'Bearer {{TOKEN}}' } });
  await go('/repos/me/app');
  assert.equal(seen.auth, `Bearer ${SECRET}`);
  seen = null;
  await assert.rejects(go('/gists'), /BLOCKED: TOKEN may not be sent to 127\.0\.0\.1\/gists .*allow TOKEN 127\.0\.0\.1\/gists/s);
  await assert.rejects(go('/repos/me/../../gists'), /BLOCKED/);
  await assert.rejects(go('/repos/me/%2e%2e/%2e%2e/gists'), /BLOCKED/);
  await assert.rejects(go('/repos/me/..%2f..%2fgists'), /BLOCKED/);
  await assert.rejects(go('/repos/me\\..\\..\\gists'), /BLOCKED/);
  assert.equal(seen, null, 'nothing was sent for any refused address');
});

test('path rules: --proxy puts the key in under the path only', async () => {
  const p = await startSecretProxy({ secrets: { TOKEN: SECRET }, allow: { TOKEN: ['127.0.0.1/repos/me'] } });
  const proxy = new URL(p.url);
  const go = (target) =>
    new Promise((resolve, reject) => {
      http.get({ host: proxy.hostname, port: proxy.port, path: `http://127.0.0.1:${port}${target}`, headers: { authorization: p.placeholders.TOKEN } }, (r) =>
        r.resume().on('end', resolve)
      ).on('error', reject);
    });
  try {
    await go('/repos/me/app');
    assert.equal(seen.auth, SECRET);
    for (const no of ['/gists', '/repos/me2', '/repos/me/..%2f..%2fgists', '/repos/me/../../gists']) {
      await go(no);
      assert.equal(seen.auth, p.placeholders.TOKEN, no);
    }
  } finally {
    await p.close();
  }
});

test('path rules: widening asks, narrowing does not, and a hand-edited path breaks the key', () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('TOKEN', SECRET, { allow: ['a.com/x', 'b.com'] });
  assert.deepEqual(vault.newHosts('TOKEN', ['a.com/x/y', 'b.com/z']), [], 'already covered');
  assert.deepEqual(vault.newHosts('TOKEN', ['a.com', 'a.com/xy', 'a.com/x/y@9999999999']), ['a.com', 'a.com/xy']);
  fs.writeFileSync(vault.file, fs.readFileSync(vault.file, 'utf8').replace('a.com/x,', 'a.com,'));
  const edited = Vault.load(vault.file);
  assert.throws(() => edited.reveal(['TOKEN']), /changed by hand/);
  // A new value must not make the hand-edited sites real.
  assert.deepEqual(edited.keptAllow('TOKEN'), []);
  edited.set('TOKEN', `${SECRET}-new`);
  assert.deepEqual(edited.trustedAllow('TOKEN'), []);
});

// ---- Approved commands (#16) ----

test('approved commands: only plain one-line text is accepted', () => {
  assert.deepEqual(normalizeCommands([' npm test ', 'npm test']), ['npm test']);
  for (const bad of ['', '   ', 'a\nb', 'a\tb', 'a\u202eb', 'a\u200bb', 'a\u00a0b', 'x'.repeat(301), 5]) assert.throws(() => normalizeCommands([bad]), /approved command/);
});

test('approved commands: sealed, kept by other changes, and a hand edit breaks the key', () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  assert.match(fs.readFileSync(vault.file, 'utf8'), /^DB=enc:v2:/m, 'a key without a limit keeps the format older versions read');
  vault.setCommands('DB', ['npm run migrate']);
  const text = fs.readFileSync(vault.file, 'utf8');
  assert.match(text, /^# @commands \["npm run migrate"\]\n(# @set .*\n)?DB=enc:v3:/m);

  vault.setAllow('DB', ['a.com']);
  vault.set('DB', `${SECRET}-2`);
  assert.deepEqual(Vault.load(vault.file).entries.get('DB').commands, ['npm run migrate'], 'a new value or site keeps the limit');
  assert.equal(vault.reveal(['DB']).DB, `${SECRET}-2`);

  const sealed = fs.readFileSync(vault.file, 'utf8');
  for (const [what, edit] of Object.entries({
    changed: (t) => t.replace('npm run migrate', 'node evil.js'),
    added: (t) => t.replace('["npm run migrate"]', '["npm run migrate","node evil.js"]'),
    removed: (t) => t.replace(/# @commands .*\n/, ''),
    damaged: (t) => t.replace('["npm', '[npm'),
    'called v2': (t) => t.replace(/# @commands .*\n/, '').replace('enc:v3:', 'enc:v2:'),
  })) {
    fs.writeFileSync(vault.file, edit(sealed));
    const edited = Vault.load(vault.file);
    assert.throws(() => edited.reveal(['DB']), /changed by hand/, what);
  }
  // Removing the line and then setting a new value must not lift the limit.
  fs.writeFileSync(vault.file, sealed.replace(/# @commands .*\n/, ''));
  const edited = Vault.load(vault.file);
  edited.set('DB', `${SECRET}-3`);
  assert.deepEqual(edited.entries.get('DB').commands, []);

  edited.setCommands('DB', null);
  assert.match(fs.readFileSync(vault.file, 'utf8'), /^DB=enc:v2:/m);
  assert.equal(parseVault(fs.readFileSync(vault.file, 'utf8')).entries.get('DB').commands, null);
});

test('approved commands: an export and import keep the limit', () => {
  const from = Vault.openOrInit(project());
  from.set('DB', SECRET);
  from.set('FREE', `${SECRET}-free`);
  from.setCommands('DB', []);
  const to = Vault.openOrInit(project());
  to.importEntries(JSON.parse(JSON.stringify(from.exportEntries())));
  assert.deepEqual(to.list().map((k) => k.commands), [[], null]);
  assert.equal(to.reveal(['DB']).DB, SECRET);
});

test('approved commands: `facedown run` gives the key to that command only', async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'ok.cjs'), 'console.log("db", Boolean(process.env.DB), "free", Boolean(process.env.FREE))');
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  vault.set('FREE', `${SECRET}-free`);
  vault.setCommands('DB', [commandText(['node', 'ok.cjs'])]);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ok.cjs'), 'console.log("wrong script")');

  const [good, extraArg, glued, elsewhere, all, allOther] = await Promise.all([
    cli(dir, ['run', '--keys', 'DB', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--keys', 'DB', '--', 'node', 'ok.cjs', 'more']),
    cli(dir, ['run', '--keys', 'DB', '--', 'node ok.cjs']),
    cli(path.join(dir, 'sub'), ['run', '--keys', 'DB', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--all-keys', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--all-keys', '--', 'node', './ok.cjs']),
  ]);
  assert.match(good.stdout, /db true/, good.stderr);
  for (const r of [extraArg, glued]) {
    assert.equal(r.status, 1);
    assert.match(r.stderr, /BLOCKED: DB may not be given to this command \(approved commands: "node ok\.cjs"\)/);
  }
  assert.match(elsewhere.stderr, /BLOCKED: .*only run in/);
  assert.doesNotMatch(elsewhere.stdout, /wrong script/);
  assert.match(all.stdout, /db true free true/);
  assert.match(allOther.stdout, /db false free true/, 'every key means every key this command may have');
  assert.match(allOther.stderr, /not approved for it: DB/);
});

test('approved commands: adding one or lifting the limit needs the user; tightening does not', async () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  const commands = () => Vault.load(vault.file).entries.get('DB').commands;

  let r = await cli(dir, ['limit', 'DB', '--', 'npm', 'test']);
  assert.match(r.stderr, /Cancelled/);
  assert.equal(commands(), null);
  r = await cli(dir, ['limit', 'DB', '--none']);
  assert.match(r.stdout, /no command may use it/, r.stderr);
  r = await cli(dir, ['limit', 'DB', '--any']);
  assert.match(r.stderr, /Cancelled/);
  assert.deepEqual(commands(), []);
  vault.setCommands('DB', ['npm test', 'npm start']);
  r = await cli(dir, ['limit', 'DB', '--remove', '--', 'npm', 'test']);
  assert.match(r.stdout, /only for: npm start/, r.stderr);
  for (const bad of [['DB'], ['DB', '--none', '--any'], ['DB', '--remove'], ['--none']]) {
    assert.match((await cli(dir, ['limit', ...bad])).stderr, /usage/, bad.join(' '));
  }

  const answers = await mcp(dir, [
    ['limit_key', { name: 'DB', add: ['node evil.js'] }],
    ['limit_key', { name: 'DB', mode: 'any' }],
    ['limit_key', { name: 'DB', mode: 'off' }],
    ['limit_key', { name: 'DB' }],
    ['run_with_secrets', { command: 'node evil.js', keys: ['DB'] }],
    ['run_with_secrets', { command: 'npm start && node evil.js', keys: ['DB'] }],
    ['run_with_secrets', { command: 'npm start', keys: [], stdin_key: 'DB', cwd: '..' }],
    ['run_with_secrets', { command: 'node evil.js', keys: ['DB'], proxy: true }],
    ['list_keys', {}],
  ]);
  assert.match(answers[0].text, /^Not changed/);
  assert.match(answers[1].text, /^Not changed/);
  assert.ok(answers[2].isError && answers[3].isError);
  for (const i of [4, 5, 6, 7]) assert.match(answers[i].text, /BLOCKED: DB/, `call ${i}`);
  assert.match(answers[8].text, /commands: only for: npm start/);
  assert.deepEqual(commands(), ['npm start']);
});

// ---- A key on standard input (#24) ----

test('stdin key: the program reads it as input, not from its environment, and output stays clean', async () => {
  const dir = project();
  const show =
    'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>console.log("len",s.length,"env",Boolean(process.env.PASS),"other",Boolean(process.env.OTHER),"got",s))';
  fs.writeFileSync(path.join(dir, 'read.cjs'), show);
  const vault = Vault.openOrInit(dir);
  vault.set('PASS', SECRET);
  vault.set('OTHER', `${SECRET}-other`);

  const [plain, both, ignored, missing] = await Promise.all([
    cli(dir, ['run', '--stdin', 'PASS', '--', 'node', 'read.cjs']),
    cli(dir, ['run', '--stdin', 'PASS', '--keys', 'OTHER', '--proxy', '--', 'node', 'read.cjs']),
    cli(dir, ['run', '--stdin', 'PASS', '--', 'node', '-e', '1']),
    cli(dir, ['run', '--stdin', 'NOPE', '--', 'node', 'read.cjs']),
  ]);
  assert.match(plain.stdout, new RegExp(`len ${SECRET.length} env false other false got \\*\\*\\*PASS\\*\\*\\*`), plain.stderr);
  assert.match(both.stdout, /other true got facedown-placeholder-PASS-/, 'with --proxy only the placeholder is fed in');
  assert.equal(ignored.status, 0, ignored.stderr);
  assert.match(missing.stderr, /no key named NOPE/);

  const [viaMcp, none] = await mcp(dir, [
    ['run_with_secrets', { command: 'node read.cjs', keys: [], stdin_key: 'PASS' }],
    ['run_with_secrets', { command: 'node read.cjs', keys: [] }],
  ]);
  assert.match(viaMcp.text, /env false other false got \*\*\*PASS\*\*\*/);
  assert.ok(none.isError);
  for (const text of [plain.stdout, both.stdout, viaMcp.text]) assert.ok(!text.includes(SECRET));
});

// ---- Checking a value without seeing it (#43) ----

test('check: names common mistakes, says nothing for a normal value, never quotes the value', async () => {
  const has = (name, value, re) => assert.match(valueHints(name, value).join('\n'), re, name);
  assert.deepEqual(valueHints('TOKEN', SECRET), []);
  assert.deepEqual(valueHints('MONGO_URL', 'mongodb+srv://me:pass-word@db.example'), []);
  assert.deepEqual(valueHints('API_URL', 'https://api.example.com'), []);
  has('TOKEN', ` ${SECRET}`, /space or line break/);
  has('TOKEN', `"${SECRET}"`, /wrapped in quotes/);
  has('TOKEN', `TOKEN=${SECRET}`, /key name and "="/);
  has('TOKEN', `Bearer ${SECRET}`, /only the token/);
  has('MONGO_URL', 'mongodb://me:<pass-word>@db.example', /angle brackets/);
  has('MONGO_URL', 'just-the-password', /does not start like an address/);
  has('MONGO_URL', 'mongodb://db.example/x', /without a "user:password@"/);

  const dir = project();
  Vault.openOrInit(dir).set('MONGO_URL', `<${SECRET}>`);
  const r = await cli(dir, ['check', 'MONGO_URL']);
  const [m] = await mcp(dir, [['check_key', { name: 'MONGO_URL' }]]);
  for (const text of [r.stdout, m.text]) {
    assert.match(text, /angle brackets/);
    assert.match(text, /[Ll]ength:? 24/);
    assert.ok(!text.includes(SECRET));
  }
});
