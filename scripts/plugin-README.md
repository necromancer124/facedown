# facedown: Claude Code plugin

A `.env` file for AI agents: Claude can **use** your secrets by name but never
**sees** the values.

This branch holds only what the plugin needs to run. It is updated
automatically with every release. The full README, with pictures, examples and
the security model, is on the main branch:
https://github.com/necromancer124/facedown#readme

## Install

```
/plugin marketplace add necromancer124/facedown
```
```
/plugin install facedown@facedown
```

Needs Node 20 or newer. Works on Windows, macOS and Linux.

## What you get

- An MCP server with eight tools: `list_keys`, `add_key`, `check_key`,
  `remove_key`, `allow_hosts`, `limit_key`, `http_request`, `run_with_secrets`.
- Slash commands: `/keys`, `/addKey`, `/removeKey`, `/allowSite`,
  `/removeSite`.

Secrets live in `.env.facedown` in your project, encrypted. You type values
into a private window on your screen, never into the chat. Claude sees key
names and descriptions, and the real values go only to your program or to the
websites you allowed.

## Links

- Full documentation: https://github.com/necromancer124/facedown#readme
- What changed: [CHANGELOG.md](CHANGELOG.md)
- Security reports: https://github.com/necromancer124/facedown/security
- License: MIT ([LICENSE](LICENSE))
