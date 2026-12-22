# What stays stable

facedown follows [semantic versioning](https://semver.org). From **1.0** on,
everything on this page keeps working within a major version: an update never
breaks a vault, a script, a plugin setup or an agent that uses it. Removing or
changing any of it needs a new major version (2.0) and a note in
[CHANGELOG.md](../CHANGELOG.md).

Before 1.0, minor versions (0.2, 0.3, …) may still change these things. Every
change is listed in the changelog.

New things (a command, a flag, a tool, an optional tool argument) can be added
in any minor version.

`test/surface.test.js` fails if a command, flag, tool or tool argument on this
page disappears by accident.

## The vault file `.env.facedown`

```ini
# facedown vault v1 id=<vault id>

# @desc what the secret is for
# @allow api.example.com,*.example.org,api.example.net/v1/me
# @commands ["npm run migrate"]
NAME=enc:v3:<base64url>
```

- The header line `# facedown vault v1 id=…` (older files say `blind-env`
  instead of `facedown`; they keep opening).
- `# @desc`, `# @allow`, `# @commands` and `# @set` lines belong to the key on
  the next line. `# @set` is when the value was last set.
- An allowed site is `host[/path][@<unix seconds>]`. A path allows that address
  and everything below it, in whole parts (`/v1/me` does not cover `/v1/me2`),
  and upper and lower case count. The number is an end time
  (`facedown allow --for`).
- `# @commands` is a JSON list of the only commands that may use the key; `[]`
  means none. Without the line, any command may.
- Values `enc:v1:` (old, allowed sites not protected), `enc:v2:` (allowed sites
  are part of the encryption) and `enc:v3:` (allowed sites and commands are).
  A key is written as `v3` only when it is limited to commands, otherwise as
  `v2`. Older formats keep opening.
- **Older versions:** facedown 0.5.3 and earlier refuse to open a vault that
  has a site with a path or an `enc:v3:` key. They never ignore the limit.
- The legacy file name `.aienv` keeps being found and read.
- The unlock key lives in `~/.facedown/keys/<vault id>.key` (keys in
  `~/.blind-env/keys/` are copied there on first use).
- Other comment lines are facedown's own and may change.

## The export file

`facedown export` writes JSON with `"format": "facedown-export"` and
`"version": 1`. Every later version can import a version 1 file.

## Command line

| Command | Flags |
|---|---|
| `facedown init` | |
| `facedown set NAME` | `--desc`, `--allow`, `--stdin`, `--allow-short` |
| `facedown list` (also `ls`) | `--json` |
| `facedown rm NAME` (also `remove`) | |
| `facedown allow NAME host…` | `--clear`, `--for` |
| `facedown limit NAME -- command` | `--remove`, `--none`, `--any`, `--ask` |
| `facedown check [NAME…]` | |
| `facedown run -- command` | `--keys`, `--all-keys`, `--stdin`, `--reason`, `--strict`, `--quiet`, `--proxy` (experimental) |
| `facedown export FILE` | |
| `facedown import FILE` (an export, or a `.env` file) | `--keep` |
| `facedown theme [NAME]` | `--accent` |
| `facedown migrate` | |
| `facedown doctor` | |
| `facedown log [NAME]` | `--limit`, `--json` |
| `facedown mcp` | |
| `facedown help`, `--version` | |

- `list --json` prints an array of `{ "name", "description", "allow",
  "temporary", "commands", "set" }`. Fields may be added, never removed or
  renamed. `commands` is `null` when every command asks the user, `[]` when
  none may use the key, `["*"]` when all may without asking, and otherwise the
  list of commands that don't have to ask.
- `run` asks the user before a command gets a key, and fails when it can't.
- `log --json` prints an array of `{ "t", "key", "via", "host"?, "command"?,
  "count"? }`, newest first. The log is `~/.facedown/use-log.jsonl`.
- Exit codes: `0` success, `1` error or cancelled, `97` a secret was printed
  while `--strict` (or `FACEDOWN_STRICT=1`) was on. For `run`, any other code is
  the program's own exit code.
- Messages printed for people (notes, warnings, errors) are not part of the
  promise and may be reworded. Masks in output keep the form `***NAME***` and
  `***NAME:encoding***`.

**Never added, in any version:** a command or tool that prints, returns or
decrypts a secret value.

## MCP tools

| Tool | Arguments (required in bold) |
|---|---|
| `list_keys` | none |
| `add_key` | **`name`**, `description`, `allow` |
| `run_with_secrets` | **`command`**, **`keys`**, `reason`, `cwd`, `timeout_seconds`, `stdin_key`, `proxy` (experimental) |
| `http_request` | **`url`**, `method`, `headers`, `body` |
| `remove_key` | **`name`** |
| `allow_hosts` | **`name`**, `add`, `remove`, `reason`, `minutes` |

Placeholders in `http_request` keep the form `{{KEY_NAME}}`. The text a tool
returns is for the agent to read, not for a program to parse, and may be
reworded.

## Claude Code plugin

The slash commands `/addKey`, `/keys`, `/removeKey`, `/allowSite` and
`/removeSite`.

## Environment variables

| Variable | What it does |
|---|---|
| `FACEDOWN_HOME` | Folder for unlock keys instead of `~/.facedown` |
| `FACEDOWN_FILE` | Use this vault file instead of searching for one |
| `FACEDOWN_DIR` | Folder the MCP server looks for a vault in |
| `FACEDOWN_STRICT=1` | Every `run` is `--strict` |
| `FACEDOWN_NO_WINDOW=1` | Never open a window (anything needing approval is refused) |
| `FACEDOWN_NO_DPAPI=1` | Windows: store the key without DPAPI (tests only) |
| `FACEDOWN_NO_KEYCHAIN=1` | macOS and Linux: keep the key in a 0600 file instead of the Keychain or keyring |
| `FACEDOWN_SKIP_DIR` | Set by the plugin: never use a vault inside this folder |
| `FACEDOWN_NO_UPDATE_CHECK=1` | Never ask npm for a newer version (also off when `CI` is set) |
| `FACEDOWN_BLOCK_INSECURE=1` | Refuse to use secrets while this version has a known security problem |
| `FACEDOWN_UPDATE_URL` | Ask this registry URL instead of `https://registry.npmjs.org/facedown` |

Other `FACEDOWN_*` variables are internal and may change.
