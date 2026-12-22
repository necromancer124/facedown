// Run a command with secrets in its environment, redacting its output.

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createRedactor, createStreamRedactor, mergeHits } from './redact.js';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where a command would expand a key onto a command line. That puts the real
 * value into a process's arguments, where other programs on the computer can
 * read it (Task Manager, `ps`), and the output cleaner never sees it.
 * Mentioning the name as plain text (`echo TOKEN is set`) is fine.
 * Returns [{ name, how }] for each key found.
 *
 * Suggested by u/Deynekin on r/mcp (#19): refuse at the tool boundary, before
 * the value is ever expanded.
 */
export function findKeyExpansions(command, names) {
  const found = [];
  for (const name of names) {
    const n = escapeRe(name);
    const patterns = [
      [new RegExp(`%${n}(?::[^%]*)?%`, 'i'), `%${name}%`], // cmd.exe, also %NAME:~0,4%
      [new RegExp(`!${n}(?::[^!]*)?!`, 'i'), `!${name}!`], // cmd.exe delayed expansion
      [new RegExp(`\\$env:${n}(?![A-Za-z0-9_])`, 'i'), `$env:${name}`], // PowerShell
      [new RegExp(`\\$\\{${n}(?:[}:#%/^,@-]|$)`), `\${${name}}`], // sh ${NAME}, ${NAME:-x}
      [new RegExp(`\\$${n}(?![A-Za-z0-9_])`), `$${name}`], // sh $NAME
    ];
    for (const [re, how] of patterns) {
      if (re.test(command)) {
        found.push({ name, how });
        break;
      }
    }
  }
  return found;
}

/** The error for findKeyExpansions hits. */
export function keyOnCommandLineMessage(hits, { tool = false } = {}) {
  const list = hits.map((h) => `${h.name} (${h.how})`).join(', ');
  const proxyHint = tool ? 'or set proxy: true' : 'or add --proxy';
  return (
    `refused: the command would put ${list} on a command line, where other programs on this computer can ` +
    'read it, and facedown cannot hide it there. Read the key inside your program instead ' +
    `(process.env.NAME, os.environ["NAME"]), use http_request for web APIs, ${proxyHint} so the command ` +
    'line only gets a placeholder.'
  );
}

/** One program and its arguments as one line of text: how `facedown run` commands are compared with approved ones. */
export function commandText(argv) {
  return argv.map(quoteForCmd).join(' ');
}

/** Give the program `text` as its whole standard input. */
function feedStdin(child, text) {
  if (text === undefined) return;
  child.stdin.on('error', () => {}); // the program may exit without reading it
  child.stdin.end(text);
}

function quoteForCmd(arg) {
  if (arg !== '' && /^[A-Za-z0-9_\-./:=\\@+,]+$/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function spawnArgv(argv, options) {
  if (process.platform === 'win32') {
    // Windows needs a shell to run .cmd/.bat launchers such as npm or npx.
    return spawn(commandText(argv), { ...options, shell: true });
  }
  return spawn(argv[0], argv.slice(1), options);
}

/**
 * For the command line: output is streamed to the terminal as it arrives.
 * `env` is what to add to the environment (default: the secrets); `stdin` is
 * text to feed the program instead of the terminal's input.
 * Resolves with { code, leaks }: the exit code and which keys the program printed.
 */
export function runStreaming(argv, secrets, { cwd, env, stdin } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnArgv(argv, {
      cwd,
      env: { ...process.env, ...(env ?? secrets) },
      stdio: [stdin === undefined ? 'inherit' : 'pipe', 'pipe', 'pipe'],
    });
    feedStdin(child, stdin);
    const out = createStreamRedactor(secrets, (t) => process.stdout.write(t));
    const err = createStreamRedactor(secrets, (t) => process.stderr.write(t));
    child.stdout.on('data', (c) => out.write(c));
    child.stderr.on('data', (c) => err.write(c));
    child.on('error', (e) => reject(new Error(`cannot start "${argv[0]}": ${e.message}`)));
    child.on('close', (code, signal) => {
      out.end();
      err.end();
      resolve({ code: code ?? (signal ? 1 : 0), leaks: mergeHits(out.hits(), err.hits()) });
    });
  });
}

/**
 * For the MCP server: runs a shell command and returns its (redacted) output
 * as one string, with a size cap and a timeout.
 */
export function runCaptured(command, secrets, { cwd, env, stdin, timeoutMs = 120_000, maxChars = 100_000 } = {}) {
  return new Promise((resolve) => {
    let output = '';
    let rawBytes = 0;
    let truncated = false;
    let timedOut = false;

    const child = spawn(command, {
      cwd,
      env: { ...process.env, ...(env ?? secrets) },
      shell: true,
      stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    feedStdin(child, stdin);

    // stdout and stderr are cleaned separately, each with its own decoder:
    // a secret written to stdout in two parts with stderr text in between, or
    // a multi-byte character cut between two chunks, must still be caught.
    const streams = ['stdout', 'stderr'].map((name) => ({
      name,
      redactor: createRedactor(secrets),
      decoder: new StringDecoder('utf8'),
    }));
    for (const s of streams) {
      child[s.name].on('data', (chunk) => {
        if (truncated) return;
        rawBytes += chunk.length;
        if (rawBytes > maxChars * 4) {
          truncated = true;
          return;
        }
        output += s.redactor.push(s.decoder.write(chunk));
      });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    const done = (exitCode, startError) => {
      clearTimeout(timer);
      for (const s of streams) {
        // Cut off: keep back an ending that could be the start of a secret.
        output += truncated ? s.redactor.flushIdle() : s.redactor.finish(s.decoder.end());
      }
      // Redacted first, cut second, so a cut never splits a secret.
      if (output.length > maxChars) {
        output = output.slice(0, maxChars);
        truncated = true;
      }
      const leaks = mergeHits(...streams.map((s) => s.redactor.hits()));
      resolve({ exitCode, output, truncated, timedOut, startError, leaks });
    };

    child.on('error', (e) => done(null, e.message));
    child.on('close', (code) => done(code));
  });
}
