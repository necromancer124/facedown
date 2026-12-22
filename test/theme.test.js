// How the windows look: which theme is picked, and that no choice can make a
// window unreadable. The window itself is only parsed here, never shown.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.FACEDOWN_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'facedown-home-'));
const { THEMES, detectTheme, saveTheme, savedTheme, setClient, windowColors } = await import('../src/theme.js');
const { WINDOW_SCRIPT } = await import('../src/window-windows.js');

test('theme: matches the app that opened the window', () => {
  assert.equal(detectTheme('claude-code', {}), 'claude');
  assert.equal(detectTheme('codex-mcp-client', { CLAUDECODE: '1' }), 'codex', 'the MCP client counts first');
  assert.equal(detectTheme('Visual Studio Code', {}), 'codex');
  assert.equal(detectTheme('something-else', { CLAUDECODE: '1' }), 'facedown');
  assert.equal(detectTheme('', { CLAUDECODE: '1' }), 'claude');
  assert.equal(detectTheme('', { CODEX_SANDBOX: 'x' }), 'codex');
  assert.equal(detectTheme('', { CODEX_HOME: 'x' }), 'facedown', 'only says Codex is installed');
});

test('theme: a saved choice wins, bad settings are refused or ignored', () => {
  setClient('claude-code');
  assert.deepEqual(windowColors(), THEMES.claude);
  saveTheme('codex', '#112233');
  assert.equal(windowColors().dark.Back, THEMES.codex.dark.Back);
  assert.equal(windowColors().light.Accent, '#112233');
  assert.throws(() => saveTheme('nope'), /unknown theme/);
  assert.throws(() => saveTheme('toString'), /unknown theme/);
  assert.throws(() => saveTheme('claude', 'red"/>'), /--accent/);
  fs.writeFileSync(path.join(process.env.FACEDOWN_HOME, 'settings.json'), '{"theme":"__proto__","accent":"\\"/><x"}');
  assert.deepEqual(savedTheme(), { name: 'auto', accent: null });
  fs.writeFileSync(path.join(process.env.FACEDOWN_HOME, 'settings.json'), 'not json');
  assert.deepEqual(windowColors(), THEMES.claude);
});

test('theme: every text is readable (WCAG AA) and every border can be seen, light and dark', () => {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const [name, modes] of Object.entries(THEMES)) {
    for (const [mode, c] of Object.entries(modes)) {
      for (const [fg, bg, min] of [['Text', 'Back', 4.5], ['Text', 'Inset', 4.5], ['Text', 'Hover', 4.5], ['Soft', 'Back', 4.5], ['OnMain', 'Main', 4.5], ['Edge', 'Back', 3], ['Accent', 'Back', 3]]) {
        assert.ok(contrast(c[fg], c[bg]) >= min, `${name} ${mode}: ${fg} on ${bg} is ${contrast(c[fg], c[bg]).toFixed(2)}`);
      }
    }
  }
});

test('window: fits on a command line, and builds with hostile text shown as plain text', { skip: process.platform !== 'win32' }, () => {
  assert.ok(Buffer.from(WINDOW_SCRIPT, 'utf16le').toString('base64').length < 32_000);
  const nasty = '</TextBlock><Button/> $(exit 9) `whoami` & {Binding} "@Back"';
  const script = WINDOW_SCRIPT.slice(0, WINDOW_SCRIPT.indexOf('[void]$win.ShowDialog()')) +
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Out.Write((@($ui.Heading.Text, $ui.Details.Text, $ui.Items.Children[1].Child.Text, $ui.Ok.IsDefault, $ui.Cancel.IsDefault) -join '|'))";
  for (const mode of ['confirm', 'password']) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { ...process.env, FACEDOWN_WINDOW_MODE: mode, FACEDOWN_WINDOW_TITLE: nasty, FACEDOWN_WINDOW_DETAILS: nasty, FACEDOWN_WINDOW_ITEMS: JSON.stringify(['one', nasty]), FACEDOWN_WINDOW_NOTE: '', FACEDOWN_WINDOW_OK: 'Allow', FACEDOWN_WINDOW_COLORS: JSON.stringify(THEMES.claude), FACEDOWN_PROMPT_TIMEOUT: '0' },
      encoding: 'utf8',
      windowsHide: true,
    });
    // Enter approves nothing: only the password window has its main button as default.
    assert.equal(r.stdout, [nasty, nasty, nasty, mode === 'password' ? 'True' : 'False', mode === 'password' ? 'False' : 'True'].join('|'), r.stderr);
  }
});
