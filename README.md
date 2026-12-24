# larpcode-arena-ext

larpcode-arena-ext is an extension for LarpCode that allows the arena.ai agent mode to communicate with LarpCode on the local computer, allowing Arena to do things its sandbox limits prevent: compiling code, running tests, and executing binaries on the local machine.

Arena sends a task bundle — source files plus a command, such as `cargo build` — and the local machine executes it. The result bundle returned to Arena contains the exit code, logs, changed files, and any requested output files (for example, a compiled binary).

No Arena API key and no account token are involved. Communication takes place through git branches, or by passing a bundle directly in chat.

## How to install

1. Open the LarpCode configuration folder:
   - Windows (LarpCode desktop): `%APPDATA%\ai.larpcode.desktop\xdg\config\opencode`
   - Linux/macOS: `~/.config/opencode`

   If the folder contains only `service-prod.json`, that is the desktop service registration file and can be ignored. `opencode.json` may not exist yet and can be created.

2. Create or open `opencode.json` in that folder and add the plugin entry:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [{
       "package": "github:mightyhammerheadtree/larpcode-arena-ext#main",
       "options": {
         "allowExec": true,
         "allowAny": true,
         "repo": "https://github.com/mightyhammerheadtree/larpcode-arena-ext.git"
       }
     }]
   }
   ```

   If the file already contains settings, only the `"plugins"` entry needs to be added.

3. Fully quit LarpCode, including the tray/background service, and restart it.

## How to use

The plugin registers tools that the model in LarpCode can call from chat. No additional commands are required.

- `Run arena_status` — reports the plugin configuration and previous run results.
- `Pick up pending tasks` — fetches task bundles from the configured repository, executes them locally, and pushes the results back.
- `Build my project at C:\path\to\project` — packages a local folder as a task bundle and runs it.
- `Pick up tasks from https://github.com/you/other-repo.git` — runs the same process against a different repository. Any repository can be specified per call; `options.repo` is the default.

## How a task works

Arena places a task bundle on the `arena/tasks` branch of a repository. LarpCode executes the bundle and pushes the result to the `arena/results` branch of the same repository.

A task bundle has the following form:

```json
{
  "id": "build-hello",
  "mode": "build",
  "command": ["cargo", "build", "--release"],
  "artifacts": ["target/release/*"],
  "files": [{ "path": "src/main.rs", "encoding": "base64", "data": "…" }]
}
```

The files are written into an isolated run directory, the command is executed without a shell, and the result bundle contains the exit code, logs, changed files, and the files matched by `artifacts`.

## Safety considerations

- Nothing is executed unless `allowExec` is enabled.
- `allowAny: true` permits any program contained in a task bundle to run on the local machine. The configured `repo` should therefore be a trusted repository.
- Tasks run in a separate directory, with a restricted environment and a timeout.

## If runs come back `blocked`

`arena_status` reports `pluginVersion`, where the settings came from (`allowExec` source), and the loaded plugin path. If `allowExec` is `false` despite options in `opencode.json`, the installed copy is likely an older pinned version: the plugin entry must end in `#main` (a bare entry stays on the first installed version), then LarpCode must be fully restarted. Environment variables `ARENA_BRIDGE_ALLOW_EXEC=1` and `ARENA_BRIDGE_ALLOW_COMMANDS="cargo test;cargo build"` also work as a fallback.

## Development

The plugin itself has no dependencies and runs inside LarpCode. Running the tests requires Node.js 20 or newer:

```sh
npm test
```

Repository layout: `plugin/` contains the LarpCode/OpenCode plugin, `src/core.mjs` executes task bundles, `src/git-transport.mjs` fetches tasks and pushes results, and `test/` contains the test suite.
