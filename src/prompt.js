// Ask the human for a secret value without the AI seeing it.
//
//  - In a real terminal: a prompt with hidden typing.
//  - Without a terminal (the AI started us): a small password window that
//    appears on the user's screen. Windows uses a PowerShell/WinForms window,
//    macOS a native dialog (osascript), Linux a zenity dialog (GNOME, KDE and
//    most desktops have it).

import { spawn, spawnSync } from 'node:child_process';
import { splitRule } from './format.js';
import { describeAllow } from './vault.js';

export class PromptCancelled extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'PromptCancelled';
  }
}

export function canPromptInTerminal() {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

/**
 * Which kind of window this computer can show, or null: 'powershell'
 * (Windows), 'osascript' (macOS) or 'zenity' (Linux with a desktop).
 */
export function windowBackend() {
  // FACEDOWN_NO_WINDOW=1 can only take a permission away (nothing gets
  // approved without a window), so it is safe for tests and headless use.
  if (process.env.FACEDOWN_NO_WINDOW === '1') return null;
  if (process.platform === 'win32') return 'powershell';
  if (process.platform === 'darwin') {
    // Over SSH there is nobody at the screen to answer a dialog.
    if (process.env.SSH_CONNECTION || process.env.SSH_TTY) return null;
    return 'osascript';
  }
  if (process.platform === 'linux') {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
    return hasZenity() ? 'zenity' : null;
  }
  return null;
}

let zenityCache;
function hasZenity() {
  if (zenityCache === undefined) {
    const res = spawnSync('zenity', ['--version'], { encoding: 'utf8', timeout: 10_000 });
    zenityCache = !res.error && res.status === 0;
  }
  return zenityCache;
}

export function canPromptInWindow() {
  return windowBackend() !== null;
}

export function promptTerminal(label) {
  return new Promise((resolve, reject) => {
    const { stdin, stderr } = process;
    let value = '';
    stderr.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const finish = (fn, arg) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      stderr.write('\n');
      fn(arg);
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(resolve, value);
        if (ch === '\u0003' || ch === '\u001b') return finish(reject, new PromptCancelled());
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const WINDOW_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$name    = $env:FACEDOWN_PROMPT_NAME
$details = $env:FACEDOWN_PROMPT_DETAILS
$timeout = [int]$env:FACEDOWN_PROMPT_TIMEOUT
$titleText = $env:FACEDOWN_PROMPT_TITLE
$noteText  = $env:FACEDOWN_PROMPT_NOTE
$okText    = $env:FACEDOWN_PROMPT_OK

$form = New-Object System.Windows.Forms.Form
$form.Text = 'facedown'
$form.ClientSize = New-Object System.Drawing.Size(440, 214)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)

$title = New-Object System.Windows.Forms.Label
$title.Location = New-Object System.Drawing.Point(16, 14)
$title.Size = New-Object System.Drawing.Size(408, 22)
$title.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
$title.Text = $titleText
$title.AutoEllipsis = $true

$info = New-Object System.Windows.Forms.Label
$info.Location = New-Object System.Drawing.Point(16, 40)
$info.Size = New-Object System.Drawing.Size(408, 54)
$info.Text = $details

$box = New-Object System.Windows.Forms.TextBox
$box.Location = New-Object System.Drawing.Point(16, 100)
$box.Size = New-Object System.Drawing.Size(408, 24)
$box.UseSystemPasswordChar = $true

$note = New-Object System.Windows.Forms.Label
$note.Location = New-Object System.Drawing.Point(16, 132)
$note.Size = New-Object System.Drawing.Size(408, 20)
$note.ForeColor = [System.Drawing.SystemColors]::GrayText
$note.Text = $noteText

$ok = New-Object System.Windows.Forms.Button
$ok.Text = $okText
$ok.Location = New-Object System.Drawing.Point(254, 170)
$ok.Size = New-Object System.Drawing.Size(80, 28)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.Location = New-Object System.Drawing.Point(344, 170)
$cancel.Size = New-Object System.Drawing.Size(80, 28)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel

$form.Controls.AddRange(@($title, $info, $box, $note, $ok, $cancel))
$form.AcceptButton = $ok
$form.CancelButton = $cancel

$script:timedOut = $false
$timer = New-Object System.Windows.Forms.Timer
if ($timeout -gt 0) {
  $timer.Interval = $timeout * 1000
  $timer.Add_Tick({ $script:timedOut = $true; $timer.Stop(); $form.Close() })
  $timer.Start()
}
$form.Add_Shown({ $form.Activate(); $box.Focus() })

$result = $form.ShowDialog()
if ($script:timedOut) {
  [Console]::Out.Write('TIMEOUT')
} elseif ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write('OK:' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($box.Text)))
} else {
  [Console]::Out.Write('CANCEL')
}
`;

/**
 * Opens a password window on the user's screen. By default it asks for a
 * secret value; `title`, `note` and `okText` reword it (for a passphrase).
 */
export function promptWindow(name, details = '', timeoutSeconds = 300, { title, note, okText } = {}) {
  const texts = {
    title: title ?? `Enter the secret value for ${name}`,
    note: note ?? 'It is encrypted on this computer. The AI never sees what you type here.',
    okText: okText ?? 'Save',
  };
  const backend = windowBackend();
  if (backend === 'osascript') return promptWindowMac(details, timeoutSeconds, texts);
  if (backend === 'zenity') return promptWindowZenity(details, timeoutSeconds, texts);
  return promptWindowWindows(name, details, timeoutSeconds, texts);
}

function promptWindowWindows(name, details, timeoutSeconds, { title, note, okText }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(WINDOW_SCRIPT, 'utf16le').toString('base64')],
      {
        env: {
          ...process.env,
          FACEDOWN_PROMPT_NAME: name,
          FACEDOWN_PROMPT_DETAILS: details,
          FACEDOWN_PROMPT_TIMEOUT: String(timeoutSeconds),
          FACEDOWN_PROMPT_TITLE: title,
          FACEDOWN_PROMPT_NOTE: note,
          FACEDOWN_PROMPT_OK: okText,
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    let out = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', (e) => reject(new Error(`cannot open the password window: ${e.message}`)));
    child.on('close', () => {
      out = out.trim();
      if (out.startsWith('OK:')) resolve(Buffer.from(out.slice(3), 'base64').toString('utf8'));
      else if (out === 'TIMEOUT') reject(new PromptCancelled('nobody answered the password window in time'));
      else if (out === 'CANCEL') reject(new PromptCancelled());
      else reject(new Error('the password window failed to open'));
    });
  });
}

const CONFIRM_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$titleText = $env:FACEDOWN_CONFIRM_TITLE
$details   = $env:FACEDOWN_CONFIRM_DETAILS
$okText    = $env:FACEDOWN_CONFIRM_OK
$timeout   = [int]$env:FACEDOWN_PROMPT_TIMEOUT

$form = New-Object System.Windows.Forms.Form
$form.Text = 'facedown'
$form.ClientSize = New-Object System.Drawing.Size(460, 200)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Segoe UI', 9)

$title = New-Object System.Windows.Forms.Label
$title.Location = New-Object System.Drawing.Point(16, 14)
$title.Size = New-Object System.Drawing.Size(428, 44)
$title.UseMnemonic = $false
$title.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
$title.Text = $titleText

$info = New-Object System.Windows.Forms.Label
$info.Location = New-Object System.Drawing.Point(16, 62)
# As tall as the text needs, so nothing the user approves is ever cut off, and
# "&" is shown as it is (a command can hold "&&").
$info.Font = $form.Font # the height below is measured with it
$info.UseMnemonic = $false
$info.AutoSize = $true
$info.MaximumSize = New-Object System.Drawing.Size(428, 0)
$info.Text = $details
$extra = [Math]::Max(0, $info.GetPreferredSize((New-Object System.Drawing.Size(428, 0))).Height - 86)
$form.ClientSize = New-Object System.Drawing.Size(460, (200 + $extra))

$ok = New-Object System.Windows.Forms.Button
$ok.Text = $okText
$ok.Location = New-Object System.Drawing.Point(254, (158 + $extra))
$ok.Size = New-Object System.Drawing.Size(90, 28)
$ok.DialogResult = [System.Windows.Forms.DialogResult]::OK

$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.Location = New-Object System.Drawing.Point(354, (158 + $extra))
$cancel.Size = New-Object System.Drawing.Size(90, 28)
$cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel

$form.Controls.AddRange(@($title, $info, $ok, $cancel))
# Enter and Escape both mean Cancel: approving takes a deliberate click.
$form.AcceptButton = $cancel
$form.CancelButton = $cancel

$script:timedOut = $false
$timer = New-Object System.Windows.Forms.Timer
if ($timeout -gt 0) {
  $timer.Interval = $timeout * 1000
  $timer.Add_Tick({ $script:timedOut = $true; $timer.Stop(); $form.Close() })
  $timer.Start()
}
$form.Add_Shown({ $form.Activate(); $cancel.Focus() })

$result = $form.ShowDialog()
if ($script:timedOut) { [Console]::Out.Write('TIMEOUT') }
elseif ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write('YES') }
else { [Console]::Out.Write('CANCEL') }
`;

/** A yes/no window. Resolves true only if the user clicked the OK button. */
export function confirmWindow({ title, details, okText = 'Allow', timeoutSeconds = 120 }) {
  const backend = windowBackend();
  if (backend === 'osascript') return confirmWindowMac({ title, details, okText, timeoutSeconds });
  if (backend === 'zenity') return confirmWindowZenity({ title, details, okText, timeoutSeconds });
  return confirmWindowWindows({ title, details, okText, timeoutSeconds });
}

function confirmWindowWindows({ title, details, okText, timeoutSeconds }) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(CONFIRM_SCRIPT, 'utf16le').toString('base64')],
      {
        env: {
          ...process.env,
          FACEDOWN_CONFIRM_TITLE: title,
          FACEDOWN_CONFIRM_DETAILS: details,
          FACEDOWN_CONFIRM_OK: okText,
          FACEDOWN_PROMPT_TIMEOUT: String(timeoutSeconds),
        },
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    let out = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', (e) => reject(new Error(`cannot open the confirmation window: ${e.message}`)));
    child.on('close', () => {
      out = out.trim();
      if (out === 'YES') resolve(true);
      else if (out === 'CANCEL' || out === 'TIMEOUT') resolve(false);
      else reject(new Error('the confirmation window failed to open'));
    });
  });
}

// ---- macOS: native dialogs through osascript (JavaScript for Automation) ----
//
// All text goes in through environment variables, never the script source,
// so a key description can't inject code. The dialog answers on stdout the
// same way the Windows window does: OK:<base64>, YES, CANCEL or TIMEOUT.

const MAC_SCRIPT = `
ObjC.import('Foundation');
function env(k) {
  const v = $.NSProcessInfo.processInfo.environment.objectForKey(k);
  return v.isNil() ? '' : ObjC.unwrap(v);
}
function run() {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  app.activate();
  const mode = env('FACEDOWN_MAC_MODE');
  const ok = env('FACEDOWN_MAC_OK');
  const text = env('FACEDOWN_MAC_TEXT');
  const opts = {
    withTitle: 'facedown',
    buttons: ['Cancel', ok],
    cancelButton: 'Cancel',
  };
  const timeout = parseInt(env('FACEDOWN_PROMPT_TIMEOUT'), 10);
  if (timeout > 0) opts.givingUpAfter = timeout;
  if (mode === 'password') {
    opts.defaultAnswer = '';
    opts.hiddenAnswer = true;
    opts.defaultButton = ok;
    opts.withIcon = 'note';
  } else {
    // Return means Cancel: approving takes a deliberate click.
    opts.defaultButton = 'Cancel';
    opts.withIcon = 'caution';
  }
  let r;
  try {
    r = app.displayDialog(text, opts);
  } catch (e) {
    return e.errorNumber === -128 ? 'CANCEL' : 'ERROR';
  }
  if (r.gaveUp) return 'TIMEOUT';
  if (r.buttonReturned !== ok) return 'CANCEL';
  if (mode !== 'password') return 'YES';
  const data = $(r.textReturned).dataUsingEncoding($.NSUTF8StringEncoding);
  return 'OK:' + ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}
`;

function runMacDialog(env) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', () => resolve(out.trim()));
  });
}

async function promptWindowMac(details, timeoutSeconds, { title, note, okText }) {
  let out;
  try {
    out = await runMacDialog({
      FACEDOWN_MAC_MODE: 'password',
      FACEDOWN_MAC_TEXT: [title, details, note].filter(Boolean).join('\n\n'),
      FACEDOWN_MAC_OK: okText,
      FACEDOWN_PROMPT_TIMEOUT: String(timeoutSeconds),
    });
  } catch (e) {
    throw new Error(`cannot open the password window: ${e.message}`);
  }
  if (out.startsWith('OK:')) return Buffer.from(out.slice(3), 'base64').toString('utf8');
  if (out === 'TIMEOUT') throw new PromptCancelled('nobody answered the password window in time');
  if (out === 'CANCEL') throw new PromptCancelled();
  throw new Error('the password window failed to open');
}

async function confirmWindowMac({ title, details, okText, timeoutSeconds }) {
  let out;
  try {
    out = await runMacDialog({
      FACEDOWN_MAC_MODE: 'confirm',
      FACEDOWN_MAC_TEXT: [title, details].filter(Boolean).join('\n\n'),
      FACEDOWN_MAC_OK: okText,
      FACEDOWN_PROMPT_TIMEOUT: String(timeoutSeconds),
    });
  } catch (e) {
    throw new Error(`cannot open the confirmation window: ${e.message}`);
  }
  if (out === 'YES') return true;
  if (out === 'CANCEL' || out === 'TIMEOUT') return false;
  throw new Error('the confirmation window failed to open');
}

// ---- Linux: zenity dialogs ----
//
// The text is passed as an argument (it holds only names, descriptions and
// sites, never a value); the typed value comes back on stdout. zenity exits
// 0 for OK, 1 for Cancel or closing the window, 5 when the timeout ran out.

const pango = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function runZenity(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('zenity', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function promptWindowZenity(details, timeoutSeconds, { title, note, okText }) {
  const text = `<b>${pango(title)}</b>\n\n${[details, note].filter(Boolean).map(pango).join('\n\n')}`;
  let res;
  try {
    res = await runZenity([
      '--entry',
      '--hide-text',
      '--title=facedown',
      `--text=${text}`,
      `--ok-label=${okText}`,
      '--cancel-label=Cancel',
      ...(timeoutSeconds > 0 ? [`--timeout=${timeoutSeconds}`] : []),
    ]);
  } catch (e) {
    throw new Error(`cannot open the password window: ${e.message}`);
  }
  if (res.code === 0) return res.out.replace(/\r?\n$/, '');
  if (res.code === 5) throw new PromptCancelled('nobody answered the password window in time');
  if (res.code === 1) throw new PromptCancelled();
  throw new Error('the password window failed to open');
}

async function confirmWindowZenity({ title, details, okText, timeoutSeconds }) {
  // zenity turns "\n" and the like into characters: keep a command's backslashes as they are.
  const show = (s) => pango(s).replace(/\\/g, '\\\\');
  const text = `<b>${show(title)}</b>\n\n${show(details ?? '')}`;
  let res;
  try {
    res = await runZenity([
      '--question',
      '--title=facedown',
      `--text=${text}`,
      `--ok-label=${okText}`,
      '--cancel-label=Cancel',
      // Enter means Cancel: approving takes a deliberate click.
      '--default-cancel',
      ...(timeoutSeconds > 0 ? [`--timeout=${timeoutSeconds}`] : []),
    ]);
  } catch (e) {
    throw new Error(`cannot open the confirmation window: ${e.message}`);
  }
  if (res.code === 0) return true;
  if (res.code === 1 || res.code === 5) return false;
  throw new Error('the confirmation window failed to open');
}

function confirmTerminal(question) {
  return new Promise((resolve) => {
    const { stdin, stderr } = process;
    stderr.write(`${question} [y/N] `);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.once('data', (answer) => {
      stdin.pause();
      resolve(/^\s*y(es)?\s*$/i.test(answer));
    });
  });
}

/**
 * Ask the user to approve sending a key to new hosts. Resolves true or false.
 * When a window can open it is always a window, even from a terminal, so a
 * program that types into a terminal cannot answer it.
 */
export async function confirmNewHosts(name, hosts, { description, forText } = {}) {
  // Rules may carry an end time ("host@<seconds>"): show it as "host (until 14:30)".
  const shown = hosts.map((h) => describeAllow([h]));
  const target = hosts.length === 1 ? splitRule(hosts[0]).host : `${hosts.length} new sites`;
  const title = `Allow ${name} to be sent to ${target}${forText ? ` for ${forText}` : ''}?`;
  const details = [
    description ? `${name}: ${description}` : null,
    `New: ${shown.join(', ')}`,
    'Only allow sites you trust with this secret. If you did not ask for this, click Cancel.',
  ]
    .filter(Boolean)
    .join('\n');
  return confirmAction({ title, details, okText: 'Allow' });
}

/** Ask the user to let these commands use a key. Resolves true or false. */
export function confirmCommands(name, commands, { description, folder } = {}) {
  return confirmAction({
    title: commands.length === 1 ? `Let this command use ${name}?` : `Let these ${commands.length} commands use ${name}?`,
    details: [
      ...commands,
      `Runs in: ${folder}`,
      description ? `${name}: ${description}` : null,
      'The command gets the real value. A script it starts can be changed later. If you did not ask for this, click Cancel.',
    ]
      .filter(Boolean)
      .join('\n'),
    okText: 'Allow',
  });
}

/** Ask the user to let any command use a limited key again. Resolves true or false. */
export function confirmAnyCommand(name, { description } = {}) {
  return confirmAction({
    title: `Let any command use ${name}?`,
    details: [
      description ? `${name}: ${description}` : null,
      'This removes its list of approved commands. If you did not ask for this, click Cancel.',
    ]
      .filter(Boolean)
      .join('\n'),
    okText: 'Allow',
  });
}

/**
 * Ask the user to approve something. Resolves true or false.
 * When a window can open it is always a window, even from a terminal, so a
 * program that types into a terminal cannot answer it.
 */
export async function confirmAction({ title, details, okText }) {
  if (canPromptInWindow()) return confirmWindow({ title, details, okText });
  if (canPromptInTerminal()) return confirmTerminal(`${title}\n${details}\n`);
  throw new PromptCancelled('there is no window or terminal to ask the user in');
}

/** Ask the user to approve deleting a key. Resolves true or false. */
export function confirmDelete(name, { description } = {}) {
  return confirmAction({
    title: `Delete the secret ${name}?`,
    details: [
      description ? `${name}: ${description}` : null,
      'It is removed from this vault and cannot be recovered. Code that uses it will stop working.',
      'If you did not ask for this, click Cancel.',
    ]
      .filter(Boolean)
      .join('\n'),
    okText: 'Delete',
  });
}

export function describeKeyForPrompt({ description, allow, previousAllow = [], replacing }) {
  const lines = [];
  if (description) lines.push(description);
  const added = (allow ?? []).filter((h) => !previousAllow.includes(h));
  const newNote = replacing && added.length ? `  (NEW: ${added.join(', ')}, only save if you asked for this)` : '';
  lines.push(
    allow?.length ? `Can be sent to: ${allow.join(', ')}${newNote}` : 'Not allowed in web requests (no hosts set).'
  );
  if (replacing) lines.push('This replaces the value saved before.');
  return lines.join('\n');
}

/**
 * Ask the user for a passphrase (export and import). When a window can open
 * it is always a window, even from a terminal, like the confirmations: a program that types
 * into a terminal cannot answer it. There is deliberately no stdin or
 * environment-variable way in: whoever knows the passphrase can open the export.
 */
export async function askPassphrase({ title, details, okText, note, again }) {
  const ask = async (label, button) => {
    if (canPromptInWindow()) {
      return promptWindow('', details, 300, {
        title: label,
        okText: button,
        note: note ?? 'The AI never sees what you type here.',
      });
    }
    if (canPromptInTerminal()) return promptTerminal(`${label} (hidden): `);
    throw new PromptCancelled('there is no window or terminal to ask for the passphrase in');
  };
  const first = await ask(title, again ? 'Next' : okText);
  if (!again) return first;
  const second = await ask(again, okText);
  if (first !== second) throw new PromptCancelled('the two passphrases are different, nothing was written');
  return first;
}
