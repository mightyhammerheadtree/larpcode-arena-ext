# larpcode-arena-ext

A LarpCode / OpenCode **extension** that connects an Arena-side agent to
your local machine — specifically so the Arena bot can say *"compile this
Rust for me"* and your machine says *"sure pal"*, then sends back the
binary, the build log, and any files the build changed.

It is **not** an Arena API client. The Arena API can't be used for this
(a long story), and this extension doesn't touch arena.ai account tokens
or session cookies either — those are fragile and asking to be rotated.
Instead, both sides already share something that works: **files**. The
unit of work is a self-contained *task bundle* (JSON: embedded source +
an argv build/test command) that travels over git, an HTTPS relay you
control, or a drag-and-drop web page — no git required on your machine
for the latter two.

```
Arena sandbox ──task bundle (main.rs + ["cargo","build","--release"])──▶ your machine (LarpCode plugin / bridge)
              ◀──result bundle (logs + target/release/hello binary)────  compiles, tests, runs it
```

## The extension (plugin) — start here

Inside LarpCode (current builds speak the OpenCode V2 plugin API) the
extension registers four tools the model can call, plus an
`arena-bridge` skill:

| tool | what it does |
| --- | --- |
| `arena_bridge_once` | pick up pending tasks from a git repo (`arena/tasks` → execute → push `arena/results`) — the Arena-enlistment entry point, no CLI needed |
| `arena_status` | bridge config (`allowExec`, allowlist, repo) + results of previous runs on this machine |
| `arena_run_task` | execute a task bundle here: materialize embedded files into a clean run dir, run its command (`cargo build`, `go test`, …) if allowlisted, return logs / changed files / artifact paths |
| `arena_new_task` | package a local directory into a bundle under `.arena/tasks/<id>.json` (auto-detects cargo/go/npm builds) to send back out |

Gating is configured per plugin entry (recommended — works in the desktop
app with no environment variables) or via env vars as fallback:

```json
{
  "plugins": [{
    "package": "github:mightyhammerheadtree/larpcode-arena-ext#main",
    "options": {
      "allowExec": true,
      "allowCommands": ["cargo test", "cargo build", "go build", "go test"],
      "repo": "https://github.com/you/your-repo.git"
    }
  }]
}
```

**Broader presets.** Entries are argv prefixes, so `["cargo"]` allows every
cargo subcommand (`build`, `test`, `clippy`, `run`, …) and `["go"]` every go
tool. A full-dev preset you can paste into `options.allowCommands`:

```json
"allowCommands": [
  "cargo", "rustc", "go", "node", "npm", "pnpm", "yarn", "bun", "deno",
  "python", "python3", "pip", "pip3", "pytest", "uv", "poetry",
  "make", "cmake", "ninja", "gcc", "g++", "clang", "clang++",
  "dotnet", "java", "mvn", "gradle", "./gradlew", "ruby", "bundle", "php"
]
```

**Full-anything mode.** Set `"allowAny": true` in options (or an allowlist
entry `"*"` in the CLI/daemon) to permit *any* program — including binaries
bundled inside the task itself, which no prefix list can enumerate. It is
still gated by `allowExec`, still argv-only (no shell parsing), still
timeout-killed with a scrubbed env. Understand what you're opting into:
any build already executes bundle code (`build.rs`, npm scripts, codegen),
so for task sources you trust, the allowlist is typo-protection, not a
security boundary — `allowAny` removes that protection deliberately.
From a compromised `arena/tasks` branch, `allowAny` = remote code execution
on this machine, full stop. Windows tip: prefer direct executables
(`cargo`, `go`, `node`, `python`); package-manager shims may need their
`.cmd` form (`npm.cmd`) since spawning is shell-less.

**Getting outputs back.** A task lists `artifacts` globs for files to
return (`target/release/*`, `dist/**`, `out/*.exe`, `**/*.dll`, …);
changed source files and stdout/stderr tails always come back
automatically. Caps: logs keep the last 256 KiB per stream, artifacts
embed in JSON up to 10 MiB (raw files ride the git results branch beyond
that), changed text files embed up to 1 MiB each.

Env equivalents (read per call): `ARENA_BRIDGE_ALLOW_EXEC=1`,
`ARENA_BRIDGE_ALLOW_COMMANDS="cargo test;cargo build;go build;go test"`,
`ARENA_BRIDGE_REPO=…`.

Without `ALLOW_EXEC=1` every run reports `blocked`; a command whose argv
doesn't match an allowlist prefix reports `rejected` and nothing executes.
There is no shell anywhere — argv arrays only, scrubbed environment,
timeout-killed. See [docs/PROTOCOL.md](docs/PROTOCOL.md#security-model).

### Install the plugin

This repo **is** the upload: it lives at
`github.com/mightyhammerheadtree/larpcode-arena-ext` (merge the working
branch into `main`, then install from Git — no npm publish needed).

**Route 1 — install from Git (recommended).** Add the entry below to your
global LarpCode config (V2 config key is `"plugins"`, plural). **Where that
file is depends on how you run LarpCode** — LarpCode isolates itself from
upstream OpenCode, so on Windows the desktop app does *not* use
`~/.config/opencode/`:

- **LarpCode desktop (Windows) & standalone Windows CLI:**
  `%APPDATA%\ai.larpcode.desktop\xdg\config\opencode\opencode.json`
  (dev/local-channel builds: `ai.larpcode.desktop.dev` instead of
  `ai.larpcode.desktop`). Quickest way there: `Win+R` →
  `%APPDATA%\ai.larpcode.desktop\xdg\config\opencode` → Enter, then open
  `opencode.json` in Notepad/VS Code (run LarpCode once first if the folder
  doesn't exist yet; create the file if it's missing). If the folder contains only
  `service-prod.json`, that's normal — that's the desktop service
  registration, not config (leave it alone); `opencode.json` simply
  hasn't been created yet.
- **Linux/macOS CLI:** `~/.config/opencode/opencode.json` (or
  `$XDG_CONFIG_HOME/opencode/opencode.json` if you set it).
- **Upstream OpenCode** (if you also run it): `~/.config/opencode/opencode.json`
  — a *separate* file from LarpCode's on Windows; edit the one for the app
  you're installing into.

Merge the snippet into the existing JSON (add to `"plugins"` if the key is
already there — don't overwrite your other settings), then fully quit and
relaunch LarpCode (including its tray/background service) so it reloads:

```json
{
  "plugins": [{
    "package": "github:mightyhammerheadtree/larpcode-arena-ext#main",
    "options": {
      "allowExec": true,
      "allowCommands": ["cargo build", "cargo test", "go build", "go test"],
      "repo": "https://github.com/you/your-repo.git"
    }
  }]
}
```

(The bare-string form `"github:mightyhammerheadtree/larpcode-arena-ext#main"`
also works, but then execution stays gated off until you add options/env —
see the plugin section above.)

or from a terminal: `larpcode plugin add github:mightyhammerheadtree/larpcode-arena-ext#main`
(upstream spelling: `opencode plugin add …`). `#main` follows the branch
(updates checked on startup / every 24h); omit it to pin the installed
version. The root `package.json` `exports` map points the loader at
`plugin/v2.js`, and `../src/core.mjs` resolves inside the installed clone.

**Route 2 — local directory clone (no config editing).** Clone this repo
keeping its layout intact into a discovered plugins directory — under the
same global config folder as Route 1 (e.g. on Windows desktop:
`%APPDATA%\ai.larpcode.desktop\xdg\config\opencode\plugins\larpcode-arena-ext\`),
or per-project `<project>/.opencode/plugins/larpcode-arena-ext/` — or
reference any clone by path/`file://…` directory in `"plugins"` (local
entries must be *directories*, not single files). Discovery loads it with
no `opencode.json` change at all. This is also how you test unmerged
branches: clone, checkout the branch, point LarpCode at it.

…then restart LarpCode and ask it: *"arena_status"*. The bundled skill and
the three `arena_*` tools should appear. (Desktop builds also list plugins
under Settings → Extensions → Plugins.)

### Using it in LarpCode chat

Once the plugin is listed (Settings → Extensions → Plugins), just talk to
the model in a new chat — the tools are model-callable, there are no slash
commands to memorize:

- *"Run arena_status"* — shows gating config and past runs. Always start here.
- *"Use arena_bridge_once on https://github.com/you/your-repo.git"* — fetches
  pending Arena tasks from `arena/tasks`, compiles/tests them here, pushes
  results + artifacts to `arena/results`. (If `options.repo` is set, just
  say *"pick up pending arena tasks"*.)
- *"Use arena_new_task to package C:\\path\\to\\my-rust-proj with detect,
  then arena_run_task on it"* — bundles a local project and builds it here,
  returning the binary path + log.
- *"Run this bundle: <paste task JSON>"* — executes a bundle handed to you
  by an Arena-side agent.

**Which repos can Arena put tasks on?** Any of yours — per project
(`arena/tasks` branch on that project, the natural fit for Arena sessions,
which can only push to their own repo) or one central mailbox repo for all
projects (bundles are self-contained; results come back to the mailbox).
LarpCode polls exactly the repos it's told: `options.repo` is the default
for `arena_bridge_once`, and you can pass a different `repo` per call.
There's no auto-discovery across your GitHub — see
[docs/PROTOCOL.md](docs/PROTOCOL.md#which-repo-hosts-the-tasks).

If a run comes back `blocked`/`rejected`, `arena_status` shows which gate
refused; adjust `options` in `opencode.json` and restart LarpCode.

**Classic OpenCode (V1)** — same clone, entrypoint is `plugin/v1.js`
(point `opencode.json`'s `plugin` array at it, or drop the repo in a
plugins dir). *(Untested against a live classic install — the tool logic
is shared and unit-tested; only the registration wrapper differs.)*

> LarpCode loads a repo-local `.opencode/plugins/arena-ext/` shim too, so
> opening this repo as a project dogfoods the extension — but for other
> projects use the install above.

## No LarpCode open? The standalone bridge

The same executor runs headless. Three transports move bundles:

```sh
# 1) git — needs git locally. Tasks on arena/tasks, results pushed to arena/results.
node src/bridge.mjs watch --repo https://github.com/you/your-repo.git \
  --allow-exec --allow-command "cargo test" --allow-command "cargo build"

# 2) HTTPS poll — no git needed; any tiny relay you control (see PROTOCOL).
node src/bridge.mjs watch --poll-url https://relay.example.com \
  --allow-exec --allow-command "go test"

# 3) web UI — no git, no relay. Drag a bundle onto http://127.0.0.1:4317, download the result.
node src/bridge.mjs ui --allow-exec --allow-command "cargo build --release"
```

(Skip `--allow-exec` and tasks come back `blocked`/stay pending — safe to
leave running and eyeball first.)

## "Compile this for me" walkthrough

1. **Arena side** packages code + build into a bundle:
   `node src/new-task.mjs --id build-hello --from-dir examples/rust-hello --detect`
   → `.arena/tasks/build-hello.json` (`command: ["cargo","build","--release"]`,
   `artifacts: ["target/release/*"]` auto-detected). See
   [arena-agent/AGENTS.snippet.md](arena-agent/AGENTS.snippet.md) for the
   instructions an Arena agent follows.
2. Bundle travels (git push / relay POST / file drop).
3. **Your side** executes: files land in `.arena-bridge/runs/build-hello/src`,
   `cargo build --release` runs, stdout/stderr captured.
4. Result goes back the same way it arrived: `status`, exit code, log
   tails, changed files, and the compiled binary (base64 ≤10 MiB in JSON;
   raw file on the git results branch up to 100 MiB).

Runnable payloads live in [`examples/`](examples/): `rust-hello/`,
`go-hello/`, `node-compile/` (the one used for the live demo in tests/CI
environments without Rust/Go — same fields, command is `node build.mjs`).

## Why not the official Arena API / account token?

Because you said the API path can't be used here, and the other obvious
hack — scraping the arena.ai web session — breaks constantly and puts the
account at risk. The file-bundle design needs neither: it also works when
the "Arena side" is any other agent/environment that can produce a JSON
file, and when the local side is air-gapped except for a human carrying
files (UI transport).

## Development

Zero runtime dependencies. Node ≥ 20 (22+ recommended, like larpview).

```sh
npm test     # 19 tests: validation, allowlist, executor, plugin tools,
             # git-transport full loop, HTTPS poll vs mock relay, web UI,
node src/bridge.mjs --help
node src/new-task.mjs --help   # (flags documented at top of file)
```

Layout: `src/core.mjs` (bundles + executor, transport-free) ·
`src/git-transport.mjs` (git tasks/results plumbing, shared by CLI + plugin) ·
`src/bridge.mjs` (CLI: git/poll/UI transports) · `src/new-task.mjs` ·
`plugin/v2.js` (LarpCode) · `plugin/v1.js` (classic OpenCode) ·
`plugin/shared.mjs` (tool logic) · `docs/PROTOCOL.md` ·
`arena-agent/AGENTS.snippet.md` · `examples/`.

**Honest status:** core, transports, and tool logic are tested end-to-end
(including a real git push/fetch loop against a bare remote). The V2
plugin wrapper is written against LarpCode's own published plugin API
(`packages/plugin/src/README.md` in Tazmyan/LarpCode) but has not yet been
loaded inside a live LarpCode desktop build — please try `arena_status`
first thing and report what the loader says.
