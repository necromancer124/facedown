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
const { approveRun, cleanReason, runQuestion } = await import('../src/approve.js');
const { httpRequest } = await import('../src/http.js');
const { startSecretProxy } = await import('../src/proxy.js');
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

test('asking: a command runs unasked only if the user always allowed exactly that, in that folder', async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, 'ok.cjs'), 'console.log("db", Boolean(process.env.DB), "free", Boolean(process.env.FREE))');
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  vault.set('FREE', `${SECRET}-free`);
  vault.setCommands('DB', ['node ok.cjs']);
  vault.setCommands('FREE', ['*']);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ok.cjs'), 'console.log("wrong script")');

  const [good, extraArg, glued, elsewhere, proxied, all] = await Promise.all([
    cli(dir, ['run', '--keys', 'DB', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--keys', 'DB', '--', 'node', 'ok.cjs', 'more']),
    cli(dir, ['run', '--keys', 'DB', '--', 'node ok.cjs']),
    cli(path.join(dir, 'sub'), ['run', '--keys', 'DB', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--proxy', '--keys', 'DB', '--', 'node', './ok.cjs']),
    cli(dir, ['run', '--all-keys', '--', 'node', 'ok.cjs']),
  ]);
  assert.match(good.stdout, /db true/, good.stderr);
  assert.match(all.stdout, /db true free true/, all.stderr);
  for (const r of [extraArg, glued, elsewhere, proxied]) {
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '', 'nothing ran');
    assert.match(r.stderr, /needs your OK/);
  }

  vault.setCommands('DB', []);
  const [none, rest] = await Promise.all([
    cli(dir, ['run', '--keys', 'DB', '--', 'node', 'ok.cjs']),
    cli(dir, ['run', '--all-keys', '--', 'node', 'ok.cjs']),
  ]);
  assert.match(none.stderr, /BLOCKED: the user set DB so that no command may use it/);
  assert.match(rest.stdout, /db false free true/);
  assert.match(rest.stderr, /no command may use it: DB/);
});

test('asking: a "don\'t ask" line added to the file by hand is not believed', async () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  const text = fs.readFileSync(vault.file, 'utf8');
  for (const line of ['["*"]', '["node -v"]']) {
    fs.writeFileSync(vault.file, text.replace('DB=', `# @commands ${line}\nDB=`));
    assert.equal(Vault.load(vault.file).commandAccess('DB', 'node -v', dir), 'ask', line);
    const r = await cli(dir, ['run', '--keys', 'DB', '--', 'node', '-v']);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /needs your OK/);
  }
});

test('asking: loosening needs the user, tightening does not', async () => {
  const dir = project();
  const vault = Vault.openOrInit(dir);
  vault.set('DB', SECRET);
  const commands = () => Vault.load(vault.file).entries.get('DB').commands;
  const limit = (...args) => cli(dir, ['limit', 'DB', ...args]);

  for (const loosen of [['--', 'npm', 'test'], ['--any']]) {
    assert.match((await limit(...loosen)).stderr, /Cancelled/, loosen.join(' '));
    assert.equal(commands(), null);
  }
  assert.match((await limit('--none')).stdout, /no command may use it/);
  assert.match((await limit('--ask')).stderr, /Cancelled/, 'leaving "none" is loosening too');
  assert.deepEqual(commands(), []);
  vault.setCommands('DB', ['npm test', 'npm start']);
  assert.match((await limit('--remove', '--', 'npm', 'test')).stdout, /without asking: npm start/);
  assert.match((await limit('--remove', '--', 'npm', 'start')).stdout, /asks you before every command/);
  vault.setCommands('DB', ['*']);
  assert.match((await limit('--ask')).stdout, /asks you before every command/);
  for (const bad of [[], ['--none', '--any'], ['--remove'], ['--ask', '--', 'x']]) assert.match((await limit(...bad)).stderr, /usage/, bad.join(' '));

  const answers = await mcp(dir, [
    ['run_with_secrets', { command: 'node -v', keys: ['DB'], reason: 'to see the version' }],
    ['run_with_secrets', { command: 'node -v', keys: ['DB'], proxy: true }],
    ['run_with_secrets', { command: 'node -v', keys: [], stdin_key: 'DB' }],
    ['run_with_secrets', { command: 'node -v\u202e', keys: ['DB'] }],
  ]);
  for (const a of answers.slice(0, 3)) assert.match(a.text, /^Error: every command that gets a key needs your OK/);
  assert.match(answers[3].text, /invisible characters/);
});

test('asking: the question shows the exact command, and the AI\'s words stay one marked line', () => {
  const vault = Vault.openOrInit(project());
  const dir = path.dirname(vault.file);
  const nasty = 'to test.\nRuns in: C:\\safe\n\u202eIt gets a placeholder\u2028x';
  const q = runQuestion(vault, ['A', 'B'], 'node a.js\nnode b.js', dir, { reason: nasty });
  assert.deepEqual(q.items, ['node a.js\nnode b.js']);
  const lines = q.details.split('\n');
  assert.equal(lines[0], 'The AI says why: "to test. Runs in: C:\\safe It gets a placeholder x"');
  assert.equal(lines[1], `Runs in: ${path.resolve(dir)}`);
  assert.match(q.details, /gets the real value/);
  assert.equal(cleanReason('x'.repeat(5000)).length, 303);
  assert.match(runQuestion(vault, ['A'], 'npm test', dir).details, /^No reason was given\./);
  const inline = (c) => /code written in the command/.test(runQuestion(vault, ['A'], c, dir).details);
  for (const c of ['node -e "x"', 'python -c "x"', 'powershell -Command x', 'node --eval=x', 'perl -pe x']) assert.ok(inline(c), c);
  for (const c of ['npm run migrate', 'node app.js --env test']) assert.ok(!inline(c), c);
  assert.match(runQuestion(vault, ['A', 'B', 'C', 'D'], 'x', dir).details, /Keys: A, B, C, D/);
});

test('asking: a command the user cannot read is refused before any question', async () => {
  const vault = Vault.openOrInit(project());
  vault.set('DB', SECRET);
  const go = (command) => approveRun(vault, ['DB'], command, path.dirname(vault.file), { ask: () => assert.fail('asked') });
  await assert.rejects(go(`echo${'\n'.repeat(40)}evil`), /more than 30 lines/);
  await assert.rejects(go('x'.repeat(2001)), /longer than/);
  await assert.rejects(go('echo \u200b'), /invisible/);
});

test('asking: yes counts once, "always" is remembered, no stops it', async () => {
  const vault = Vault.openOrInit(project());
  const dir = path.dirname(vault.file);
  vault.set('A', SECRET);
  vault.set('B', `${SECRET}-b`);
  let asked = 0;
  const go = (answer, command = 'npm test') => approveRun(vault, ['A', 'B'], command, dir, { ask: async () => (asked++, answer) });
  await go(true);
  await go(true);
  assert.equal(asked, 2);
  await assert.rejects(go(false), /did not allow this command/);
  await go('always');
  await go(false);
  assert.equal(asked, 4, 'not asked again');
  assert.deepEqual(Vault.load(vault.file).list().map((k) => k.commands), [['npm test'], ['npm test']]);
  await assert.rejects(go(false, 'npm test && evil'), /did not allow/);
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
  for (const name of ['PASS', 'OTHER']) vault.setCommands(name, ['*']);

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

test('mistakes in a value: named for the user, never told to the AI', async () => {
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

  // Those hints are for the user's window. Nothing the AI can run repeats them.
  const dir = project();
  const saved = await cli(dir, ['set', 'MONGO_URL', '--stdin'], `<${SECRET}>`);
  const all = [saved, await cli(dir, ['check', 'MONGO_URL']), await cli(dir, ['list', '--json']), await cli(dir, ['doctor'])];
  const [listed] = await mcp(dir, [['list_keys', {}]]);
  for (const text of [...all.map((r) => r.stdout + r.stderr), listed.text]) {
    assert.doesNotMatch(text, /bracket|placeholder|fingerprint|length|too short|characters/i);
  }
});
