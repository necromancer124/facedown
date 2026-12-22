// Questions only the user can answer: may this command have these keys, and is
// this value really what you meant?
//
// Why every command asks (#43): a program that has a key can print facts about
// it ("is the first letter an a?"), and enough of those give the key away. No
// output cleaner can catch that, so a person looks at the command first.

import path from 'node:path';
import { normalizeCommands } from './format.js';
import { valueHints } from './hints.js';
import { PromptCancelled, canPromptInTerminal, canPromptInWindow, confirmAction, describeKeyForPrompt, promptTerminal, promptWindow } from './prompt.js';
import { ANY_COMMAND, MIN_VALUE_LENGTH, sameFolder } from './vault.js';

const MAX_SHOWN = 2000;
const MAX_LINES = 30;

/** The user must be able to read all of it, exactly as it will run. */
function checkReadable(command) {
  const why =
    command.length > MAX_SHOWN ? `it is longer than ${MAX_SHOWN} characters`
    : command.split('\n').length > MAX_LINES ? `it has more than ${MAX_LINES} lines`
    : /[^\P{C}\n\r\t]|[\u2028\u2029]/u.test(command) ? 'it has invisible characters'
    : null;
  if (why) throw new Error(`the user cannot check this command, because ${why}. Put it in a script and run that.`);
}

/** The agent's own words: one short line, so it can't look like facedown's text. */
export function cleanReason(reason) {
  const text = String(reason ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 300)}...` : text;
}

/** Does the command carry code of its own (node -e, python -c, a PowerShell line)? */
const hasInlineCode = (command) => /(^|[\s"'])-{1,2}(e|c|p|pe|eval|print|command|encodedcommand|enc)(?=[\s"'=]|$)|<<|\/dev\/stdin/i.test(command);

/** The question itself, as shown. Exported for the tests. */
export function runQuestion(vault, names, command, cwd, { reason, proxy = false } = {}) {
  const why = cleanReason(reason);
  const who = names.length <= 3 ? names.join(', ') : `${names.length} keys`;
  return {
    title: `Let this command use ${who}?`,
    items: [command],
    details: [
      why ? `The AI says why: "${why}"` : 'No reason was given.',
      names.length > 3 ? `Keys: ${names.join(', ')}` : null,
      `Runs in: ${path.resolve(cwd)}`,
      proxy
        ? 'It gets a placeholder, not the real value. The real one only goes into requests to allowed sites.'
        : 'It gets the real value and could print facts about it, like its length or first letter.',
      hasInlineCode(command) ? 'It has code written in the command: read it before you allow it.' : null,
      'If you are not sure, click Cancel.',
    ]
      .filter(Boolean)
      .join('\n'),
    okText: 'Allow once',
  };
}

/** Can "Always allow" be offered for this command? Only for a plain line in the vault's folder. */
function canRemember(vault, command, cwd) {
  if (command.trim() === ANY_COMMAND || !sameFolder(cwd, path.dirname(vault.file))) return false;
  try {
    normalizeCommands([command]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make sure the user lets this command have these keys: ask, unless they chose
 * "Always allow" for it before. Throws if a key is closed to commands, or if
 * the user says no. `ask` runs the question (the MCP server queues it, so
 * there is one window at a time).
 */
export async function approveRun(vault, names, command, cwd, { reason, proxy, ask = (question) => question() } = {}) {
  const access = names.map((name) => [name, vault.commandAccess(name, command, cwd)]);
  const closed = access.filter(([, a]) => a === 'never').map(([n]) => n);
  if (closed.length) {
    throw new Error(`BLOCKED: the user set ${closed.join(', ')} so that no command may use it. For web APIs use http_request.`);
  }
  const asking = access.filter(([, a]) => a === 'ask').map(([n]) => n);
  if (!asking.length) return;
  checkReadable(command);

  const question = runQuestion(vault, asking, command, cwd, { reason, proxy });
  const answer = await ask(() => {
    if (!canPromptInWindow() && !canPromptInTerminal()) {
      throw new PromptCancelled(
        'every command that gets a key needs your OK, and there is no window or terminal to ask in. ' +
          'Allow it beforehand on a computer with a screen: facedown limit NAME -- command'
      );
    }
    return confirmAction({ ...question, alwaysText: canRemember(vault, command, cwd) ? 'Always allow' : undefined });
  });
  if (!answer) throw new PromptCancelled('the user did not allow this command. Do not try to get the key another way; ask them what they want');
  if (answer === 'always') {
    for (const name of asking) vault.setCommands(name, [...(vault.entries.get(name).commands ?? []), command.trim()]);
  }
}

/**
 * Ask the user for a key's value. A likely mistake is shown to the user only,
 * right here: the caller (and so the AI) just learns "saved" or "cancelled".
 */
export async function askValue(name, { description, allow, previousAllow, replacing, allowShort = false, timeoutSeconds, terminal = false }) {
  const about = describeKeyForPrompt({ description, allow, previousAllow, replacing });
  let problem = '';
  for (;;) {
    if (problem && terminal) process.stderr.write(`${problem}\n`);
    const value = terminal
      ? await promptTerminal(`Value for ${name} (hidden): `)
      : await promptWindow(name, [problem, about].filter(Boolean).join('\n'), timeoutSeconds);
    problem = '';
    if (!value) {
      problem = 'Nothing was typed. Type or paste the value, or cancel.';
      continue;
    }
    if (value.length < MIN_VALUE_LENGTH && !allowShort) {
      problem = `That was too short to hide safely: use at least ${MIN_VALUE_LENGTH} characters.`;
      continue;
    }
    const hints = valueHints(name, value);
    if (!hints.length) return value;
    const save = await confirmAction({
      title: `Save ${name} anyway?`,
      details: [...hints.map((h) => `The value ${h}.`), 'Cancel takes you back, so you can type it again. The AI is not told about this.'].join('\n'),
      okText: 'Save anyway',
    });
    if (save) return value;
  }
}
