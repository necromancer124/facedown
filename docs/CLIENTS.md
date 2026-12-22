# Using facedown with other AI tools

`facedown mcp` is a standard MCP server (stdio), so any tool that supports MCP
can use it. Claude Code has the plugin; this page is for everything else.

| App | Setup below | Tried in the app |
|---|---|---|
| Claude Code | plugin | Yes, on Windows |
| VS Code 1.132 (Copilot) | settings written | Yes, on Windows: the server started in the project folder and `list_keys` answered |
| Cursor | settings written | Not yet ([#36](https://github.com/necromancer124/facedown/issues/36)) |
| Claude Desktop | settings written | Not yet ([#7](https://github.com/necromancer124/facedown/issues/7)) |

"Not yet" means nobody has reported trying it. If one works or fails for you,
please say so in its issue, with the app's version, your system and the
facedown version.

**On Windows**, write the command as `"command": "cmd", "args": ["/c", "npx",
"-y", "facedown", "mcp"]`: many tools start servers without a shell, and then
`npx` alone cannot be found. On macOS and Linux, `"command": "npx", "args":
["-y", "facedown", "mcp"]` is enough. The snippets below use the Windows form.

## Which vault does the server use?

A vault belongs to a project folder. The server looks, in this order:

1. `FACEDOWN_DIR`, if set (and its parent folders);
2. the folder the server was started in;
3. `CLAUDE_PROJECT_DIR` (set by Claude Code).

Most editors don't start MCP servers in your project folder, so the snippets
below set `FACEDOWN_DIR` to the open workspace. Ask the agent to call
`list_keys` first: its first line says which vault it uses.

## Cursor

In your project, create `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "facedown": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "facedown", "mcp"],
      "env": { "FACEDOWN_DIR": "${workspaceFolder}" }
    }
  }
}
```

Then enable the server under *Cursor Settings → MCP*.

## VS Code (Copilot)

In your project folder, create `.mcp.json` (the same file Claude Code reads):

```json
{
  "mcpServers": {
    "facedown": {
      "type": "stdio",
      "command": "cmd",
      "args": ["/c", "npx", "-y", "facedown", "mcp"]
    }
  }
}
```

No `FACEDOWN_DIR` is needed: Copilot starts the server in the project folder.
Do **not** write `"FACEDOWN_DIR": "${workspaceFolder}"` here: Copilot passes
that text through unchanged (facedown ignores it and says so in `list_keys`).
The workspace must be trusted (Workspace Trust) for the server to start; manage
it under *Chat: Open Customizations → MCP Servers*.

The older `.vscode/mcp.json` file (`"servers"` instead of `"mcpServers"`) still
works for now, but VS Code marks it deprecated (removed in February 2027).

## Claude Desktop

Claude Desktop has no project folder, so name it. Open *Settings → Developer →
Edit Config* (the file is `%APPDATA%\Claude\claude_desktop_config.json` on
Windows) and add:

```json
{
  "mcpServers": {
    "facedown": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "facedown", "mcp"],
      "env": { "FACEDOWN_DIR": "C:\\Users\\you\\code\\my-project" }
    }
  }
}
```

Restart Claude Desktop. To switch projects, change `FACEDOWN_DIR`.

## If the server does not start

- **Windows, `spawn npx ENOENT` or `EINVAL`:** the tool started `npx` without a
  shell. Use the `cmd /c` form above, or install facedown once
  (`npm install -g facedown`) and use
  `"command": "node", "args": ["<npm global folder>/facedown/src/cli.js", "mcp"]`
  (`npm root -g` prints that folder). The `node` form starts in about a second.
- **"There is no vault yet":** the server is looking in the wrong folder. Check
  `FACEDOWN_DIR`, then call `list_keys` again.
- The windows (password, confirmations) open on your screen whichever tool
  starts the server.

## Any other MCP client

Run `facedown mcp` (or `npx -y facedown mcp`) as a stdio server, with
`FACEDOWN_DIR` set to your project folder. The eight tools are described in the
[README](../README.md#for-other-ai-agents-mcp-server) and
[docs/STABILITY.md](STABILITY.md).
