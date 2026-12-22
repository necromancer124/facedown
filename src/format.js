// The .env.facedown file format (called .aienv when the project was blind-env).
//
//   # facedown vault v1 id=<vault id>
//
//   # @desc GitHub token for the API
//   # @allow github.com,api.github.com
//   GITHUB_TOKEN=enc:v1:<base64url>
//
// Names, descriptions and allowed hosts are plain text (the AI may read them).
// Values are always encrypted.

export const FILE_NAME = '.env.facedown';
/** The file name from before the rename (blind-env). Still found and read. */
export const LEGACY_FILE_NAME = '.aienv';
export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SEALED_RE = /^enc:v[123]:/;

/** Longest approved command: it has to fit in the window that asks about it. */
const MAX_COMMAND_LENGTH = 300;

// "blind-env" is the project's earlier name; vaults made by it are still read.
const HEADER_RE = /^(?:facedown|blind-env) vault v(\d+) id=([A-Za-z0-9_-]+)$/;

export function parseVault(text) {
  const vault = { id: null, entries: new Map() };
  let description = '';
  let allow = [];
  let commands = null;
  let setAt = null;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const where = `${FILE_NAME} line ${i + 1}`;

    if (!line) {
      description = '';
      allow = [];
      commands = null;
      setAt = null;
      continue;
    }

    if (line.startsWith('#')) {
      const comment = line.slice(1).trim();
      let m;
      if ((m = HEADER_RE.exec(comment))) {
        if (m[1] !== '1') throw new Error(`${where}: unsupported vault version v${m[1]}`);
        vault.id = m[2];
      } else if ((m = /^@desc\s+(.*)$/.exec(comment))) {
        description = m[1].trim();
      } else if ((m = /^@allow\s+(.*)$/.exec(comment))) {
        allow = normalizeHosts(m[1].split(/[,\s]+/));
      } else if ((m = /^@commands\s+(.*)$/.exec(comment))) {
        // Part of the encryption (enc:v3). A line that can't be read counts as
        // "no command", so a damaged line never widens what a key may do.
        try {
          commands = normalizeCommands(JSON.parse(m[1]));
        } catch {
          commands = [];
        }
      } else if ((m = /^@set\s+(\S+)$/.exec(comment))) {
        // When the value was last set. Plain information: not encrypted, and
        // editing it by hand changes nothing about what the key may do.
        setAt = Number.isNaN(Date.parse(m[1])) ? null : m[1];
      }
      continue;
    }

    const eq = line.indexOf('=');
    if (eq < 1) throw new Error(`${where}: expected NAME=enc:v1:...`);
    const name = line.slice(0, eq).trim();
    let sealed = line.slice(eq + 1).trim();
    if (sealed.length >= 2 && sealed.startsWith('"') && sealed.endsWith('"')) {
      sealed = sealed.slice(1, -1);
    }
    if (!NAME_RE.test(name)) throw new Error(`${where}: invalid key name "${name}"`);
    if (!SEALED_RE.test(sealed)) {
      // Never echo the value: it may be a plain-text secret pasted by mistake.
      throw new Error(
        `${where}: the value of ${name} is not encrypted. ` +
          `Delete that line and add the key with "facedown set ${name}".`
      );
    }
    // Only an enc:v3 value vouches for its command list. For any other value
    // the line was added by hand: ignore it, or it could switch off the asking.
    if (!sealed.startsWith('enc:v3:')) commands = null;
    vault.entries.set(name, { name, sealed, description, allow, commands, setAt });
    description = '';
    allow = [];
    commands = null;
    setAt = null;
  }

  if (!vault.id) throw new Error(`${FILE_NAME}: missing "# facedown vault v1 id=..." header`);
  return vault;
}

export function serializeVault(vault) {
  const out = [
    `# facedown vault v1 id=${vault.id}`,
    '# Names and notes are readable. Values are encrypted; the key is NOT in this folder.',
    '# Edit with the facedown tool, not by hand.',
    '# AI agents: use these keys by NAME ("facedown run --keys NAME -- <command>" or the facedown tools).',
    '# Never print, log, decode or copy a value, and never ask the user to paste one in chat.',
  ];
  for (const e of vault.entries.values()) {
    out.push('');
    if (e.description) out.push(`# @desc ${e.description}`);
    if (e.allow.length) out.push(`# @allow ${e.allow.join(',')}`);
    if (e.commands) out.push(`# @commands ${JSON.stringify(e.commands)}`);
    if (e.setAt) out.push(`# @set ${e.setAt}`);
    out.push(`${e.name}=${e.sealed}`);
  }
  return out.join('\n') + '\n';
}

const RULE_RE = /^((?:\*\.)?[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)((?:\/[A-Za-z0-9._~+:=-]+)*)\/?(@\d{9,11})?$/;

/**
 * Allowed-site rules in their one written form: host[/path][@until].
 * The host is lower case; a path keeps its case (servers tell them apart) and
 * has no slash at the end.
 */
export function normalizeHosts(hosts) {
  const seen = new Set();
  for (const h of hosts) {
    const text = String(h).trim();
    if (!text) continue;
    const slash = text.indexOf('/');
    const rule = slash === -1 ? text.toLowerCase() : text.slice(0, slash).toLowerCase() + text.slice(slash);
    // A rule may end in "@<unix seconds>": allowed until then (temporary access).
    // The whole rule is part of the encryption, so the time can't be extended by hand.
    const m = RULE_RE.exec(rule);
    if (!m) {
      throw new Error(
        `invalid host "${h}" (use a bare host like "github.com" or "*.github.com", ` +
          'or a host and a path like "api.github.com/repos/me")'
      );
    }
    const [, host, pathPart, until = ''] = m;
    if (/\/\.{1,2}(\/|$)/.test(pathPart)) throw new Error(`invalid host "${h}": the path may not contain "." or ".." parts`);
    seen.add(host + pathPart + until);
  }
  return [...seen];
}

/**
 * Approved commands, checked: each one is a single line of visible text, so
 * what the user reads in the window is exactly what gets approved.
 */
export function normalizeCommands(commands) {
  if (!Array.isArray(commands)) throw new Error('commands must be a list');
  const seen = new Set();
  for (const c of commands) {
    if (typeof c !== 'string' || !c.trim()) throw new Error('an approved command may not be empty');
    const command = c.trim();
    if (command.length > MAX_COMMAND_LENGTH) {
      throw new Error(`an approved command can be at most ${MAX_COMMAND_LENGTH} characters; put it in a script and approve that`);
    }
    // No control characters, invisible or direction-changing ones, or odd spaces.
    if (/[\p{Cc}\p{Cf}\u2028\u2029]|[^\S ]/u.test(command)) {
      throw new Error('an approved command must be one line of plain text (no line breaks or invisible characters)');
    }
    seen.add(command);
  }
  return [...seen];
}

/**
 * "api.github.com@1764000000" -> { host: 'api.github.com', until: 1764000000 };
 * until is null if permanent. `host` includes the rule's path, if it has one.
 */
export function splitRule(rule) {
  const at = rule.lastIndexOf('@');
  return at === -1 ? { host: rule, until: null } : { host: rule.slice(0, at), until: Number(rule.slice(at + 1)) };
}

/** "api.github.com/repos/me" -> { host: 'api.github.com', path: '/repos/me' }; path is '' for the whole host. */
export function splitSite(site) {
  const slash = site.indexOf('/');
  return slash === -1 ? { host: site, path: '' } : { host: site.slice(0, slash), path: site.slice(slash) };
}

/** Is `path` the prefix itself or something below it? Whole path parts only: /repos/me does not cover /repos/me2. */
export function pathUnder(prefix, path) {
  return prefix === '' || path === prefix || path.startsWith(`${prefix}/`);
}

/** Does allowing site `a` already allow everything site `b` does? (Both without an end time.) */
export function siteCovers(a, b) {
  const x = splitSite(a);
  const y = splitSite(b);
  return x.host === y.host && pathUnder(x.path, y.path);
}

/** Is this allowed-site rule still in force? */
export function ruleActive(rule, nowSeconds = Math.floor(Date.now() / 1000)) {
  const { until } = splitRule(rule);
  return until === null || until > nowSeconds;
}

export function cleanDescription(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
}
