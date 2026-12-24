# larpcode-arena-ext

Arena can't compile or run code. Your PC can. This plugin connects them.

Arena sends a small job — some files + a command like `cargo build`. Your PC runs it. Back come the log and any files it made (like the finished program).

## Install in larpcode

1. Press `Win+R`, paste this, press Enter:

   ```
   %APPDATA%\ai.larpcode.desktop\xdg\config\opencode
   ```

   Only see `service-prod` in there? Normal. Ignore it.
2. Open `opencode.json` in that folder (make it if it's not there) and paste:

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

   Already have settings in the file? Keep them — only add the `"plugins"` part.
   Linux/macOS: the file is `~/.config/opencode/opencode.json` instead.
3. Quit LarpCode fully (tray icon too). Open it again.

## Use it

In a new chat, just ask:

- `Run arena_status` — check it's alive.
- `Pick up pending tasks` — fetch Arena's jobs from the repo, run them here, send results back.
- `Build my project at C:\path\to\project` — package a local folder and build it.
- `Pick up tasks from https://github.com/you/other-repo.git` — same thing, different repo. Any of your repos works.

## How a job works

Arena puts a job file on a branch called `arena/tasks` in a repo. Your PC runs it and pushes `arena/results` back on the same repo.

A job looks like this:

```json
{
  "id": "build-hello",
  "mode": "build",
  "command": ["cargo", "build", "--release"],
  "artifacts": ["target/release/*"],
  "files": [{ "path": "src/main.rs", "encoding": "base64", "data": "…" }]
}
```

Plain English: "here are the files, run this command, send me back these output files." The reply contains the exit code, the log, any changed files, and the requested outputs.

No Arena API key. No account token. Just git.

## Safety

- Nothing runs unless `allowExec` is on.
- `allowAny: true` means *any* program in a job can run on this PC. Only point `repo` at repos you trust.
- Jobs run in a throwaway folder, cleaned environment, with a time limit.

## Dev stuff

Only needed to run the tests: Node 20 or newer. No `npm install` needed — zero dependencies.

```sh
npm test
```

Files: `plugin/` (the LarpCode/OpenCode plugin), `src/core.mjs` (runs jobs), `src/git-transport.mjs` (fetches jobs, pushes results), `test/`.
