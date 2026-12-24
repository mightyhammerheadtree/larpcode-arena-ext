---
name: arena-bridge
description: Enlist this machine for an Arena-side agent via arena_* tools — run task bundles (embedded source + cargo/go/node build or test commands) locally and return logs, changed files, and compiled artifacts; or package local code into bundles to send back.
---

# arena-bridge

This machine can be enlisted by an agent working in an Arena sandbox that
cannot compile/run code itself (no Rust/Go toolchains, restricted network).
The bridge moves self-contained **task bundles** (JSON: embedded source
files as base64 + an argv command such as `["cargo","test"]`, or a prompt
for `larpcode run`) between the Arena side and this machine. Transports:
git branches (`arena/tasks` → `arena/results`), an HTTPS relay the user
controls, or a bundle file dropped into the local bridge web UI. There is
no Arena API key and no arena.ai account token involved anywhere.

## Tools

- `arena_status` — check `allowExec`, the command allowlist, and previous
  run results (status, artifacts) on this machine. Call this first.
- `arena_run_task` — execute a task bundle JSON here. Files are
  materialized into a clean run dir (`.arena-bridge/runs/<id>/src`),
  the command runs **only** if execution is enabled
  (`ARENA_BRIDGE_ALLOW_EXEC=1`) and the argv matches the allowlist
  (`ARENA_BRIDGE_ALLOW_COMMANDS`, `;`-separated argv prefixes like
  `cargo test;go build`). Returns status, exit code, stdout/stderr tails,
  changed source files, and artifact paths (e.g. `target/release/<bin>`).
  Statuses: `ok`, `failed`, `blocked` (execution disabled),
  `rejected` (not allowlisted), `plan`.
- `arena_chat` — (optional, only if the user configured an Arena session
  via env/credentials file) ask arena.ai directly from inside this
  session for a second opinion. Stateless chat, no attachments/tools.
  If it reports "not configured", tell the user to set
  ARENA_EMAIL/ARENA_PASSWORD or ARENA_COOKIE themselves — never ask them
  to paste credentials into the chat.
- `arena_new_task` — package a local directory into a bundle under
  `.arena/tasks/<id>.json` (auto-detects `cargo build --release` from
  Cargo.toml, `go build ./...` from go.mod, `npm test` from package.json)
  so it can be sent to the Arena side or another machine.

## Rules of thumb

- Never claim a build ran if `arena_run_task` returned `blocked` or
  `rejected` — report which gate refused and what env change unblocks it.
- Artifacts live in the run dir; copy them where the user asks. Their
  sha256 is in the result.
- Task bundles never carry shell strings — only argv arrays, executed
  without a shell, with a scrubbed environment and a timeout.
- If the user has no git available, use the standalone bridge instead:
  `node src/bridge.mjs ui` serves a drag-and-drop page on 127.0.0.1 where
  the same bundles can be run and result bundles downloaded.
