// Common mistakes in a saved value, found without showing it.
//
// An agent that debugs a login problem would otherwise write its own script
// that prints facts about the value (#43). This is a short, fixed list of
// questions instead: it can't be asked anything else, so it can't be used to
// guess a value piece by piece. Never add a hint that depends on input from
// the caller, or that quotes any part of the value.

const DATABASE = ['mongodb', 'mongodb+srv', 'postgres', 'postgresql', 'mysql', 'mariadb', 'redis', 'rediss', 'amqp', 'amqps'];
const SCHEMES = [...DATABASE, 'http', 'https', 'ftp', 'sftp', 'ssh', 'smtp', 'smtps', 'ws', 'wss'];

/** Returns a list of short sentences; empty when nothing looks wrong. */
export function valueHints(name, value) {
  const hints = [];
  const trimmed = value.trim();
  if (trimmed !== value) hints.push('starts or ends with a space or line break');
  if (/^(["'`]).*\1$/s.test(trimmed)) hints.push('is wrapped in quotes, which are part of the value');
  if (/<[^<>\s]+>/.test(value)) hints.push('has a part in <angle brackets>: maybe an example placeholder, or brackets that were kept');
  if (trimmed.toLowerCase().startsWith(`${name.toLowerCase()}=`)) hints.push('starts with the key name and "=": only the part after it belongs in the value');
  if (/^bearer\s/i.test(trimmed)) hints.push('starts with "Bearer ": usually only the token after it is the value');

  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1].toLowerCase();
  if (SCHEMES.includes(scheme)) {
    if (DATABASE.includes(scheme) && !/:\/\/[^/@]*:[^/@]+@/.test(trimmed)) {
      hints.push(`is a ${scheme}:// address without a "user:password@" part`);
    }
  } else if (/(^|_)(URL|URI|DSN)$/i.test(name)) {
    hints.push('does not start like an address (scheme://), although the key name says it is one: maybe only the password was saved');
  }
  return hints;
}
