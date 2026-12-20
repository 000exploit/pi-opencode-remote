# Changelog

## [1.0.0] - 2026-12-20

First stable release of **Pi OpenCode Remote**, a Pi extension that exposes the running Pi
session through an OpenCode v2-compatible HTTP/SSE API for OpenCode Mobile and other v2 clients.

### Highlights

- Pairing QR codes, HTTP Basic auth with 30-day hashed tokens, browser cookie redemption,
  rate limiting, token rotation, LAN/Tailscale and OpenTunnel remote modes.
- OpenCode v2 session, message, prompt, streaming, interrupt, permission, form/question, goal,
  model/provider, agent, skill, command, config, filesystem, VCS, shell, artifact and push
  notification APIs.
- Build/Plan agents with permission rulesets, saved per-session permissions and configurable
  plan shell allowlists.
- Session archive/restore, fork/revert, instructions, side questions, compaction, background
  shell promotion and per-turn git snapshot diffs.
- Git worktrees, project metadata, worktree setup commands with rollback, and session move
  across checkouts.
- Interactive PTY terminals (`/api/pty`) and experimental persistent session terminals with
  WebSocket replay, controller/observer attachments, snapshots and a built-in VT screen emulator.
- `pi-subagents` child session discovery, live child SSE streaming, tool metadata and
  `POST /api/session` child creation with `parentID`.
- Live MCP resource/template discovery and runtime MCP server connect/disconnect.
- Automatic service restart after `/reload`, auto-start in the last used mode/port, and a
  compact management hint in Pi's system prompt.

### Documentation

- Added `README.md`, `CHANGELOG.md` and the runtime `/openapi.json` contract.
- Removed temporary debug logging and local research artifacts.
