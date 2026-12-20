# Pi OpenCode Remote

Expose a running [Pi](https://pi.dev) coding-agent session through the OpenCode v2 HTTP/SSE
API. Pair the unmodified [OpenCode Mobile](https://github.com/opencode-mobile/opencode-mobile)
app with a QR code to send prompts, watch live responses, answer permission/question prompts,
browse files, review changes and manage sessions from your phone or desktop client.

Pi does the actual agent work and owns models, tools, credentials and sessions. The extension
is only an adapter between Pi and OpenCode clients. Provider credentials never leave Pi.

## Requirements

- Pi `1.8.x` (tested with `1.8.0`)
- Node `22.19+` or Bun
- An `opencode` or `opencode-go` credential configured in Pi (`/login <provider>` or
  `OPENCODE_API_KEY`)

## Install

From a clone:

```bash
git clone https://github.com/<owner>/pi-opencode-remote.git
pi install ./pi-opencode-remote
```

Or load it for one Pi run:

```bash
pi -e ./pi-opencode-remote
```

## Usage

```text
/opencode-remote              # status and a fresh pairing QR
/opencode-remote remote       # LAN/Tailscale + OpenTunnel (phone-reachable)
/opencode-remote lan          # LAN/Tailscale only
/opencode-remote local        # loopback only
/opencode-remote stop
/opencode-remote rotate       # invalidate all paired clients
```

Default port is `4096`; pass another after the mode if needed
(`/opencode-remote lan 4097`). Interactive Pi shows the QR in a modal overlay. The service
survives `/new`, `/resume`, `/fork` and `/reload`, and auto-starts in the last mode/port after
restart.

## Features

- **Mobile pairing and auth**: QR pairing, Basic auth with 30-day hashed tokens, browser
  cookie redemption, rate limiting, token rotation.
- **Sessions and chat**: sessions, prompts, streaming text/reasoning/tools, interrupts,
  permissions, forms/questions, goals, models/providers, agents, skills, slash commands,
  compaction, fork, revert and synthetic input.
- **Agents and config**: Build and Plan modes with permission rulesets; Plan blocks edits
  outside `~/.opencode/plan` and asks for shell commands. Configurable defaults, persistent
  permissions and auto-start.
- **Terminals and shells**: non-interactive shells, background commands, `/api/pty` terminals
  and persistent session terminals with WebSocket replay, resize and snapshots.
- **Files, git and worktrees**: filesystem browser, VCS status/diff/branches, git worktrees,
  project metadata/startup commands, session move and per-turn git snapshot diffs.
- **Subagents**: `pi-subagents` child sessions with live SSE streaming, tool metadata and
  child creation via `parentID`.
- **Extras**: artifacts, live MCP resources, push notifications, session archive/restore and
  auto-restart after `/reload`.

`/openapi.json` is the source of truth: it declares only routes that are actually implemented.
See [CHANGELOG.md](CHANGELOG.md) for release notes.

## Configuration

Adapter state lives in `~/.pi/agent/opencode-remote/` (`config.json`, `auth.json`,
`permissions.json`, `archived.json`, `project-meta.json`, `worktrees.json`, `snapshots.json`,
`server.json`).

`PATCH /api/experimental/config` accepts:

```json
{
  "agents": {
    "build": { "model": "opencode-go/deepseek-v4#high" },
    "plan": {
      "model": "opencode-go/kimi-k3",
      "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }]
    }
  },
  "plan": { "allowedCommands": ["git status", "git diff *"] },
  "autoStart": true
}
```

## Security

- Pairing codes are one-time, 22-character base64url strings valid for five minutes and
  stored in memory only as SHA-256 hashes.
- Every endpoint except pairing redemption requires HTTP Basic auth
  (`opencode:<token>`) or the browser session cookie.
- Tokens are scoped to the paired project directory, expire after 30 days and are stored only
  as SHA-256 hashes in `auth.json` (mode `0600`).
- `remote` uses OpenTunnel's blind TLS tunnel and also listens on LAN/Tailscale. Anyone with
  a valid paired token can drive Pi, so treat pairing access accordingly.
- Provider credentials are used only inside Pi and are never sent to clients.

## Limitations

- No plugin mutation/GUI routes, provider OAuth flows, MCP elicitation-to-form bridge or
  OpenCode plugin worktree strategies; these are either Pi-managed or have no Pi hook.
- Persistent terminals live inside the adapter process: `handoff` returns `null` and
  terminals do not survive a Pi restart. Checkpoints restore screen text and cursor, not
  colors, and `foregroundProcess` is always `null`.
- Per-turn diffs require a git repository and only cover turns prompted through the adapter.
- One active Pi runtime/cwd at a time; worktrees use the local `git` executable.

## Development

```bash
npm install
npm run typecheck
npm test
npm run check
```

Tests run the real extension entry point against a fake Pi runtime and cover pairing,
protocol detection/SSE, session workflows, permissions, questions, push, terminals, git
features, subagents, artifacts and MCP resources.

## License

MIT
