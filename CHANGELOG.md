# Changelog

All notable changes to facedown. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org). What counts as the public surface
is in [docs/STABILITY.md](docs/STABILITY.md).

## [Unreleased]

## [0.6.0] - 2026-12-22

### Added
- Allowed sites can have a path: `facedown allow GITHUB_TOKEN
  api.github.com/repos/me` allows that address and everything below it, for
  `http_request` and `--proxy`. Whole path parts only, and addresses with `..`
  or encoded slashes and dots are refused (#20, idea by u/Deynekin).
- **Every command that gets a key asks you first**, in a window with the exact
  command, its folder and the AI's reason (`reason`, `--reason`). "Always allow"
  remembers that exact command for the vault's folder, as part of the
  encryption. `facedown limit` sets this beforehand: `-- command` allows one,
  `--none` keeps a key away from all commands, `--any` never asks, `--ask` goes
  back (#16, #43).
- The add-key window warns you, and only you, when a value looks wrong (quotes,
  spaces, a `<placeholder>` left in, an address without its password), and lets
  you type it again (#43).
- `facedown run --stdin KEY` and `stdin_key` in `run_with_secrets`: give a
  program the key as its input, for options like `--password-stdin` (#24).

- FAQ: which tools read a key from their own environment variable (#24).
- New windows on Windows: sharp at any screen scaling (they were blurry above
  100%), light or dark like your apps, and each site or command to approve in
  its own box. They look close to the app that opened them; `facedown theme`
  picks a look or an accent color.

### Security
- `facedown check`, `doctor` and the messages after saving no longer say
  anything about a value: no length, no fingerprint, no "is short".
- The Windows windows start PowerShell by its full path, so a program with that
  name in the project folder can't answer for you.
- Setting a new value for a key whose allowed sites were edited by hand no
  longer keeps those sites. They were refused for the old value, but came
  along with the next `facedown set`.
- The Windows confirmation window fits its text. Long lists of sites were
  cut off, and `&` was not shown.

### Changed
- **`facedown run` and `run_with_secrets` need your OK**, also for keys you
  already have. Scripts that run without a screen or terminal are refused until
  you allow them with `facedown limit NAME -- command` (or `--any`).
- **Vault format:** facedown 0.5.3 and older refuse to open a vault that has a
  site with a path, or a choice about commands (`enc:v3:`). Vaults without
  them are written as before. See docs/STABILITY.md.
- The README and `run_with_secrets` say plainly that a program gets the real
  value, and that facts about it (its length, what it starts with) are not
  hidden (#12, #43).
- docs/CLIENTS.md: a table of which apps were really tried.
- Shorter MCP tool descriptions.
- The Claude Code plugin now installs from a lean `plugin` branch that holds
  only what it needs to run (no GIFs, docs or tests). The release workflow
  adds one commit to it per release, and every PR checks that the plugin files
  stay under 5 MiB and that the MCP server starts from them. The facedown
  marketplace points at that branch.
- The plugin has an icon: `.claude-plugin/icon.png` (1024 px, from
  `docs/images/icon.svg`, the card from the banner).

## [0.5.3] - 2026-12-05

### Changed
- README: starts with what facedown is (the opening paragraph about AI
  agents reading `.env` files is gone). No code changes.

## [0.5.2] - 2026-12-04

### Fixed
- MCP server: a `FACEDOWN_DIR` the client did not fill in (such as a literal
  `${workspaceFolder}`) is ignored, with a note in `list_keys`, instead of
  creating a vault in a folder of that name.
- `--proxy`: when an allowed site cut its reply short, the program's request
  waited forever, and `facedown run` could crash on the unhandled error. The
  program now gets a 502 and the proxy keeps working.
- `--proxy`: a host certificate that cannot be loaded is now refused with a
  502 before the tunnel opens, instead of an exception.

### Changed
- docs/CLIENTS.md: the VS Code setup uses the current `.mcp.json` format
  (`.vscode/mcp.json` is deprecated) and was tried for real with Copilot.
  Cursor and Claude Desktop are still to be tried in the apps (#36, #7).

## [0.5.1] - 2026-12-04

0.5.0 never reached npm: its release run failed on the bug fixed below. 0.5.1
is the first published version with **macOS and Linux support**; everything
listed under [0.5.0](https://github.com/necromancer124/facedown/blob/main/CHANGELOG.md#050---2026-12-04)
is in it.

### Fixed
- `--proxy`: about 1 in 128 of the temporary certificates could not be read by
  OpenSSL ("illegal padding" in the serial number), so a run could fail to
  reach an allowed site (502) or a site could not be verified. Certificates
  now always use valid DER.

## [0.5.0] - 2026-12-04

### Added
- **macOS support.** The unlock key is kept in the login Keychain, and the
  password and confirmation windows are native macOS dialogs (Return means
  Cancel in confirmations, like on Windows).
- **Linux support.** The unlock key is kept in your keyring (GNOME Keyring,
  KWallet, KeePassXC) through `secret-tool` when one runs, and falls back to a
  0600 file on machines without one. Windows are `zenity` dialogs.
- `FACEDOWN_NO_KEYCHAIN=1` keeps the key in a 0600 file on macOS and Linux.
- `facedown doctor` says how unlock keys are protected and whether windows can
  open on this system.
- Tests run on macOS and Linux in CI, and before every release.

### Fixed
- macOS: the plugin's own install folder is recognised even when it is
  reached through a symlink (`/var` is really `/private/var`).

## [0.4.0] - 2026-11-25

### Added
- `facedown import .env` moves the keys of a plain `.env` file into the
  vault (never printing a value) and offers to delete the plain-text file.
- `facedown doctor` checks the whole setup and says what's wrong.
- `facedown log` shows every use of a key (tool, site, command; never the
  value), from `~/.facedown/use-log.jsonl`. `list`, `check` and `list_keys`
  show when each value was last set. Suggested by u/Deynekin (#21, #22).
- Temporary access: `facedown allow NAME host --for 2h` and `minutes` in
  `allow_hosts` allow a site for a while only; it stops by itself, and the end
  time is part of the encryption.

### Changed
- **Breaking:** `run` and `run_with_secrets` refuse a command that expands a
  key onto its command line (`%NAME%`, `!NAME!`, `$env:NAME`, `$NAME`,
  `${NAME}`), because other programs on the computer can read a command line.
  Read keys inside the program, use `http_request`, or add `--proxy`, which
  only puts a placeholder there. Suggested by u/Deynekin (#19).
- The README says up front what 1.0 promises (accidental leaks, not a
  deliberate thief), and the `run_with_secrets` description says plainly that
  only output is cleaned. A test shows the limit with a fake token: a key the
  program writes to a file is the real value, unless `--proxy` is on.
  Suggested by u/sparkignitefire (#18).

## [0.3.0] - 2026-11-25

### Added
- `facedown run --proxy` and `run_with_secrets` with `proxy: true`
  (experimental): the program gets placeholders instead of keys, and a local
  proxy puts the real key only into HTTPS requests to that key's allowed sites,
  so a key on a command line or in a file is only the placeholder. Works with
  Node 24 `fetch`, Python (`requests`, `urllib`) and curl (also on Windows).
  Idea from a discussion with u/Deynekin on r/mcp (#23).
- README: a Thanks section for people whose ideas shaped facedown.
- `Dockerfile` and `glama.json`, so MCP directories such as Glama can start
  the server and list its tools, and the listing can be claimed.

### Fixed
- Base64 of a longer text that contains a secret (`Bearer <key>`, HTTP Basic
  `user:<key>`) is now hidden too; before, only base64 of the secret on its own
  was. Found by the `--proxy` tests.

## [0.2.1] - 2026-11-24

### Added
- Listed in the official MCP Registry as `io.github.necromancer124/facedown`
  (`server.json`, and `mcpName` in `package.json`). Each release now updates the
  listing from GitHub Actions.

### Changed
- [docs/CLIENTS.md](docs/CLIENTS.md): on Windows the snippets use
  `cmd /c npx`, because `npx` alone cannot be started by tools that start
  servers without a shell.

## [0.2.0] - 2026-11-24

### Added
- `facedown export FILE` and `facedown import FILE` move a vault to another
  computer. The export is encrypted with a passphrase only the user can type
  (in a window, or a terminal on Linux and macOS); there is no MCP tool for it.
- `facedown run --all-keys` passes every key on purpose.
- `facedown migrate` renames a vault from before the rename (`.aienv`) to
  `.env.facedown`. Commands that find an old-name vault say so once.
- [docs/STABILITY.md](docs/STABILITY.md): what stays stable from 1.0 on, and a
  test that fails if a command, flag or tool disappears.
- [docs/FAQ.md](docs/FAQ.md), [docs/CLIENTS.md](docs/CLIENTS.md) (Cursor,
  VS Code, Claude Desktop) and runnable examples in `examples/` (Node and
  Python).
- Update notice: once a day facedown checks npm for a newer version and says
  so after a command and in `list_keys`. A version marked on npm with a
  `SECURITY` message gets a loud warning; `FACEDOWN_BLOCK_INSECURE=1` makes it a
  hard stop for commands that use secrets. `FACEDOWN_NO_UPDATE_CHECK=1` (or CI)
  turns the check off. Never updates by itself; offline it stays quiet.
- Releases are published to npm from GitHub Actions with provenance, after the
  tests pass and the tag matches every version (see
  [docs/RELEASING.md](docs/RELEASING.md)).

### Fixed
- Two overlapping secrets could leak: if one secret ends with the first
  characters of another, printing the start of the first followed by the
  second hid the first and showed most of the second. Found by the new random
  stress test (`test/fuzz.test.js`), which runs in CI.
- `run_with_secrets` could show a secret when a program wrote it to stdout in
  two parts with a line on stderr in between, or when a non-ASCII character in
  the secret was cut between two pieces of output. stdout and stderr are now
  cleaned separately, each with its own decoder.

### Changed
- **Breaking:** without a terminal (for example when an AI runs it),
  `facedown run` needs `--keys A,B` or `--all-keys` instead of silently passing
  every secret. In your own terminal it works as before.
- Saving takes a lock file (`.env.facedown.lock`) and re-reads the vault first,
  so the MCP server and the CLI saving at the same moment never lose a change.
- The update notice in `list_keys` is quoted as text from npm, so an agent
  treats it as data, not instructions.

## [0.1.0] - 2026-11-10

First preview, Windows first.

### Added
- Encrypted vault `.env.facedown` (AES-256-GCM); the unlock key is kept in
  `~/.facedown/keys`, protected with DPAPI on Windows.
- Command line: `init`, `set`, `list`, `rm`, `allow`, `check`, `run`, `mcp`.
- MCP server with `list_keys`, `add_key`, `run_with_secrets`, `http_request`,
  `remove_key` and `allow_hosts`.
- Claude Code plugin with `/addKey`, `/keys`, `/removeKey`, `/allowSite` and
  `/removeSite`.
- Output cleaning: printed secrets show as `***NAME***`, including base64, hex
  and URL-encoded forms; `--strict` and `--quiet`.
- Allowed sites per key, protected by the encryption; adding one always needs
  the user's click.

### Changed
- Renamed from **blind-env** to **facedown**. Vaults made by blind-env
  (`.aienv`, `~/.blind-env`) keep working. 0.1.0 is on npm both as
  `blind-env@0.1.0` and `facedown@0.1.0`.
