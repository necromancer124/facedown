#!/usr/bin/env node
// Builds the Claude Code plugin on its own: only the files the plugin needs
// to work, with no GIFs, docs, tests or examples. The `plugin` branch holds
// exactly this, one commit per release, and the Claude plugin directory and
// the facedown marketplace install from it.
//
//   node scripts/build-plugin.mjs [--src DIR] [--out DIR] [--check]
//
//   --src    the facedown checkout to build from (default: this one)
//   --out    where to write the plugin (default: a new temporary folder)
//   --check  fail if a file is over 5 MiB (the directory's limit), or if the
//            MCP server does not start from the built plugin
//
// Prints the output folder on the last line.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : path.resolve(args[i + 1]);
};
const src = opt('--src', path.resolve(here, '..'));
const out = opt('--out', fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-plugin-')));
const check = args.includes('--check');

/** What the plugin needs, relative to the checkout. Folders are copied whole. */
export const PLUGIN_FILES = ['.gitattributes', '.claude-plugin/plugin.json', '.claude-plugin/icon.png', '.claude/commands', 'src', 'package.json', 'LICENSE', 'CHANGELOG.md'];
const MAX_FILE = 5 * 1024 * 1024;

const problems = [];
fs.mkdirSync(out, { recursive: true });
for (const entry of fs.readdirSync(out)) {
  if (entry !== '.git') fs.rmSync(path.join(out, entry), { recursive: true, force: true });
}
for (const rel of PLUGIN_FILES) {
  const from = path.join(src, rel);
  if (!fs.existsSync(from)) {
    problems.push(`missing in the checkout: ${rel}`);
    continue;
  }
  fs.cpSync(from, path.join(out, rel), { recursive: true });
}
// A short, text-only README (the full one, with its pictures, stays on main).
fs.copyFileSync(path.join(here, 'plugin-README.md'), path.join(out, 'README.md'));

if (check) {
  // 1. Every file under the size limit.
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      if (d.name === '.git') return [];
      const p = path.join(dir, d.name);
      return d.isDirectory() ? walk(p) : [p];
    });
  for (const file of walk(out)) {
    const size = fs.statSync(file).size;
    if (size > MAX_FILE) problems.push(`${path.relative(out, file)} is ${(size / 1048576).toFixed(1)} MiB (limit 5 MiB)`);
  }

  // 2. The paths in plugin.json point at real files.
  const manifest = JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin/plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8'));
  if (manifest.version !== pkg.version) problems.push(`plugin.json says ${manifest.version}, package.json says ${pkg.version}`);
  if (!fs.existsSync(path.join(out, manifest.commands)) || !fs.readdirSync(path.join(out, manifest.commands)).some((f) => f.endsWith('.md'))) {
    problems.push(`plugin.json "commands" (${manifest.commands}) has no commands`);
  }
  const server = manifest.mcpServers?.facedown;
  const fill = (s) => s.replaceAll('${CLAUDE_PLUGIN_ROOT}', out);
  const script = server && fill(server.args[0]);
  if (!script || !fs.existsSync(script)) problems.push(`plugin.json server script not found: ${server?.args?.[0]}`);

  // 3. The MCP server starts from the plugin the way Claude Code starts it,
  //    answers, and has all eight tools.
  if (script && fs.existsSync(script)) {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-plugin-smoke-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-plugin-home-'));
    const lines = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'build-plugin', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_keys', arguments: {} } },
    ];
    const env = { ...process.env, FACEDOWN_HOME: home, FACEDOWN_NO_WINDOW: '1', FACEDOWN_NO_UPDATE_CHECK: '1', FACEDOWN_NO_KEYCHAIN: '1', CLAUDE_PROJECT_DIR: project };
    for (const [k, v] of Object.entries(server.env ?? {})) env[k] = fill(v);
    delete env.FACEDOWN_DIR;
    const r = spawnSync(server.command, [script, ...server.args.slice(1)], {
      cwd: out, // Claude Code may start it anywhere; the plugin folder is the worst case
      env,
      input: lines.map((l) => JSON.stringify(l)).join('\n') + '\n',
      encoding: 'utf8',
      timeout: 30_000,
    });
    const replies = (r.stdout ?? '').trim().split('\n').filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return {};
      }
    });
    const byId = (id) => replies.find((m) => m.id === id);
    const tools = byId(2)?.result?.tools?.map((t) => t.name).sort() ?? [];
    const expected = ['add_key', 'allow_hosts', 'check_key', 'http_request', 'limit_key', 'list_keys', 'remove_key', 'run_with_secrets'];
    if (byId(1)?.result?.serverInfo?.version !== pkg.version) problems.push(`MCP server did not start or reported the wrong version (${r.stderr?.trim() || r.error?.message || 'no answer'})`);
    if (JSON.stringify(tools) !== JSON.stringify(expected)) problems.push(`MCP tools are [${tools}], expected [${expected}]`);
    const listText = byId(3)?.result?.content?.[0]?.text ?? '';
    if (!/no vault yet/.test(listText)) problems.push(`list_keys from the plugin gave: ${listText || 'no answer'}`);
    if (fs.existsSync(path.join(out, '.env.facedown'))) problems.push('the server made a vault inside the plugin folder');
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (problems.length) {
  for (const p of problems) console.error(`build-plugin: ${p}`);
  process.exit(1);
}
console.log(`build-plugin: ${check ? 'built and checked' : 'built'} (${PLUGIN_FILES.length} entries + README.md)`);
console.log(out);
