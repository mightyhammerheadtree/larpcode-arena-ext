<!--
  Snippet for an Arena-side agent (paste into the session instructions, or
  the repo's AGENTS.md on the tasks branch). This is how YOU enlist the
  user's LarpCode machine to compile/run code your sandbox cannot.
-->

## Enlisting the local machine via arena-bridge

You cannot run Rust/Go/native builds or binaries here. The user's machine
can, via task bundles on loopback transports. Protocol: docs/PROTOCOL.md
in the larpcode-arena-ext repo.

### To get code compiled/tested locally

1. Write a task bundle JSON (create via the repo's tooling if you have the
   checkout: `node src/new-task.mjs --id <id> --from-dir <dir> --detect`
   — it auto-detects `cargo build --release` from Cargo.toml,
   `go build ./...` from go.mod, `npm test` from package.json; or
   hand-write the JSON: files base64-embedded, `command` as argv array,
   `artifacts` globs like `target/release/*`).
2. Commit it to branch `arena/tasks` at `.arena/tasks/<id>.json` and push.
   (Alternative if the user gave you a relay URL: POST the bundle to
   `{relay}/tasks/<id>` per docs/PROTOCOL.md; if they gave you nothing,
   hand them the `.json` file to drop into their bridge UI.)
3. Tell the user the task id and ask them to run the bridge
   (`arena-bridge watch --repo <remote> --allow-exec --allow-command "cargo build"`
   or the in-LarpCode `arena_run_task` tool). Then end your turn — the
   loop is asynchronous.
4. On a later turn: fetch branch `arena/results`, read
   `.arena/results/<id>/result.md` + `result.json` (status, exit code,
   stdout/stderr tails, changedFiles with contents, artifacts with
   sha256; raw artifact files live under `artifacts/` on that branch).
5. Iterate with a **new** task id (ids are consume-once). Apply changed
   files back to the real branch yourself; don't assume the local machine
   committed anything to your code branch.

### Rules

- `command` is an argv array, never a shell string. No `sh -c`, no pipes.
- A result of `blocked` means the user's bridge has execution off;
  `rejected` means the command isn't on their allowlist. Both are config
  answers to relay to the user verbatim — never retry around them.
- Never embed secrets in bundles. The local env is scrubbed; builds that
  need credentials won't have them, by design.
- Keep bundles small: source only (no `target/`, `node_modules/` — the
  tooling skips those dirs). Artifacts over 10 MiB come back as raw files
  on the git results branch, not base64.
