# arena-bridge protocol

Three moving parts: an **Arena-side agent** (works in a sandbox with files
and git, but no Rust/Go toolchain and no way to run your binaries), a
**task bundle** (plain JSON, the only thing that travels), and your
machine running the **bridge** — as a LarpCode/OpenCode plugin, as the
standalone daemon, or behind the local web UI. The executor is identical
in all three forms; only the transport differs.

No Arena API key is used. No arena.ai session cookie or account token is
read, stored, or sent anywhere. Authentication is whatever the transport
already has: your git remote credentials, a shared token header on your
own relay, or physically handing over a file.

## Task bundle

```json
{
  "version": 1,
  "id": "build-hello-001",
  "title": "Compile the Rust hello binary",
  "mode": "build",
  "command": ["cargo", "build", "--release"],
  "artifacts": ["target/release/*"],
  "timeout": 900,
  "files": [
    { "path": "Cargo.toml", "encoding": "base64", "data": "…" },
    { "path": "src/main.rs", "encoding": "base64", "data": "…" }
  ]
}
```

| field | rules |
| --- | --- |
| `id` | required, `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. Used as the run/result identity — resubmitting the same id after a result exists is a no-op on the git transport. |
| `mode` | `build` \| `shell` (run `command` in the materialized files), `larpcode` (run `<agentBin> run <prompt>` instead; **not** allowlist-gated, gated only by `--allow-exec`), `plan` (never executes; reports what would run). |
| `command` | required for `build`/`shell`. An argv **array** — there is no shell string anywhere in the protocol, and execution uses `spawn(argv[0], argv.slice(1), { shell: false })`. |
| `prompt` | required for `larpcode`. |
| `files` | source payload, base64 per file. Paths must be relative, no `..`, no duplicates. Written into a fresh run dir before anything runs. |
| `artifacts` | glob patterns (`*` within a segment, `**` across) for output files to collect after the run, relative to the run dir (e.g. `target/release/*`). |
| `timeout` | seconds, default 600, capped by the bridge's `--timeout`. |

Build the JSON by hand, with `node src/new-task.mjs` (see its `--help`
flags), or from inside LarpCode with the `arena_new_task` tool
(auto-detect: `Cargo.toml` → `cargo build --release` +
`target/release/*`; `go.mod` → `go build ./...`; `package.json` → `npm test`).

## Result bundle

```json
{
  "version": 1,
  "id": "build-hello-001",
  "status": "ok | failed | blocked | rejected | plan",
  "mode": "build",
  "command": ["cargo", "build", "--release"],
  "exitCode": 0,
  "durationMs": 8123,
  "startedAt": "…", "finishedAt": "…",
  "stdout": "…(tail, ≤256KiB)", "stderr": "…",
  "artifacts": [
    { "path": "target/release/arena-hello", "size": 4313000,
      "sha256": "…", "encoding": "base64", "data": "…" }
  ],
  "changedFiles": [
    { "path": "src/main.rs", "sha256": "…", "size": 90,
      "encoding": "base64", "data": "…", "deleted": false }
  ],
  "filesWritten": ["Cargo.toml", "src/main.rs"]
}
```

- `status`: `ok` (exit 0), `failed` (non-zero / timeout / spawn error),
  `blocked` (bridge started without `--allow-exec`), `rejected`
  (argv not on this machine's allowlist), `plan` (mode `plan`).
- Artifact `data` is base64-embedded only up to 10 MiB
  (`BUNDLE_ARTIFACT_CAP` in `src/core.mjs`); larger artifacts are listed
  with `size`/`sha256` and `data: null`. On the git transport the raw
  file is still pushed under `artifacts/` (100 MiB cap) so multi-MB Rust
  binaries survive intact.
- `changedFiles` compares the run dir before/after: new/modified/deleted
  paths, with contents embedded for text files ≤1 MiB. Binaries belong in
  `artifacts`, not here.
- Stdout/stderr are tails (last 256 KiB each), never heads — build logs
  put the interesting part at the end.

Rendered forms: `result.md` (same fields as frontmatter + sections) is
written next to `result.json` on the git transport.

## Transports

### 1. Git (primary; needs git on the local machine)

- Arena side pushes task bundles to `.arena/tasks/<id>.json` on branch
  `arena/tasks` (configurable).
- Bridge (daemon `watch`/`once`, or invoked manually) fetches, executes
  pending ids in `.arena/results/`-absent order, and pushes results to
  branch `arena/results` at `.arena/results/<id>/{result.json,result.md,artifacts/…}`.
  Results are committed with git plumbing (`hash-object`/`update-index`/
  `commit-tree`) — no checkout juggling, and the user's own working tree
  is never touched: the bridge keeps its own clone under `--work-dir`.
- `blocked`/`rejected` results are **not** reported back by default, so a
  task survives a misconfigured bridge run (fix flags, run again). Pass
  `--report-blocked` to write them anyway.
- `node src/bridge.mjs status --repo <url>` lists pending/done ids.

### 2. HTTPS poll (no git needed; needs a relay you control)

```
GET  {poll-url}/tasks                 -> { "tasks": [ <bundle>, … ] }  (or a bare array)
POST {poll-url}/tasks/<id>/result     <- <result bundle JSON>
```

Header `x-bridge-token: $ARENA_BRIDGE_TOKEN` is sent when the env var is
set; a relay should check it (and HTTPS is strongly advised — artifact
bytes travel in the POST body). Anything that can serve those two routes
works: a 30-line serverless function, a VPS script, a GitHub Actions
workflow you trigger… The Arena side needs *some* way to POST a bundle
to it (a normal agent with internet access can `curl` it).

### 3. Web UI file drop (no git, no relay, air-gap friendly)

`node src/bridge.mjs ui` serves a page on `127.0.0.1:4317` (lerpview
style): the user drag-drops a bundle `.json` (downloaded from wherever
the Arena side put it — repo, chat attachment, USB stick), hits Run, and
downloads `result-<id>.json` (artifacts embedded up to the bundle cap) to
hand back. Execution on this transport is still gated by the server-side
`--allow-exec` + allowlist; the page cannot widen them.

## Arena-side agent instructions

See [`arena-agent/AGENTS.snippet.md`](../arena-agent/AGENTS.snippet.md) —
drop it into the Arena session's instructions. In short: write the task
bundle files, commit them to `arena/tasks`, tell the user the ids, then
on a later turn fetch `arena/results`, read `result.md`/`result.json`,
grab artifacts (or the base64), and iterate (fix source → new task id →
…). The loop is asynchronous by design; both sides poll.

## Which repo hosts the tasks?

Bundles are self-contained (source embedded), so the hosting repo is a
routing choice, not a build input. Two patterns:

- **Per-project (natural for Arena sessions).** An Arena agent session
  cloned from project X pushes `.arena/tasks/*.json` to X's `arena/tasks`
  branch — that session's credentials can only push to its own repo, so
  this is the pattern that works fully automatically. LarpCode picks X up
  via `arena_bridge_once` (repo argument, or `options.repo` as the
  default), executes, and pushes `arena/results` back to X (needs your
  machine's git credentials for X).
- **Central mailbox.** One dedicated repo (e.g. this repo's `arena/tasks`)
  carries bundles for *every* project: the Arena side pushes bundles
  there, your machine builds whatever project the bundle describes, and
  results/changed-files come back to the mailbox for the Arena side to
  apply to the real project. Automatic pushing requires the Arena session
  to be opened on the mailbox repo; from other sessions, carry the bundle
  file manually (web-UI drop or paste into `arena_run_task`) — that path
  is repo-independent.

LarpCode does **not** auto-discover repos: it polls exactly the repos it
is told, one `arena_bridge_once` call (or one daemon `watch` process) per
repo. Each repo gets its own bridge clone (`clone-<hash of remote>` under
the work dir), so alternating repos in one workDir is safe.

## Security model

Read this before enabling `--allow-exec`:

- A task bundle that passes the gates **runs code on your machine**. That
  is the point ("compile this for me"), and it is also the risk. The
  gates are: explicit `--allow-exec` opt-in per bridge/plugin session,
  an argv-prefix allowlist (`cargo test` allows `cargo test --release`
  but never `cargo build`), no shell interpretation, a scrubbed
  environment (only `PATH`, toolchain homes like `CARGO_HOME`/`GOPATH`,
  locale/temp vars — API keys from your shell env are **not** passed),
  a per-task timeout with `SIGKILL`, and payload paths that cannot escape
  the run dir.
- The git branch is a trust boundary: anyone who can push to
  `arena/tasks` on that remote can submit tasks. Use a private repo (or a
  branch only you/an agent you control can push), and treat a results
  branch as untrusted *output* until you've looked at it.
- Allowlist entries are argv prefixes (`["cargo"]` = every cargo
  subcommand); the wildcard entry `["*"]` (plugin option `"allowAny": true`)
  permits any program, including binaries bundled in the task. That mode
  is still opt-in and exec-gated, but from an untrusted tasks branch it is
  equivalent to remote code execution — builds already run bundle code
  (`build.rs`, scripts, codegen), so treat the allowlist as protection
  against accidents, not against a malicious bundle source.
- Builds may use the network when the toolchain needs it (crates.io,
  Go module proxy, npm). There is no sandbox beyond the run-dir +
  env scrub unless you run the bridge inside a container/VM yourself —
  recommended if you routinely let agents enlist the machine.
- `mode: "larpcode"` hands the prompt to your local `larpcode run`,
  which then operates under LarpCode's own permission system. It is not
  allowlist-gated (prompts aren't argv), so treat it as full local-agent
  trust gated only by `--allow-exec`.
