# larpcode-arena-ext 👋

So here's the deal: Arena is awesome at writing code, but it lives in a little sandbox where it can't actually *run* anything — no `cargo build`, no tests, nada. Your PC has no such problem.

This plugin hooks the two of them up. Arena drops off a small job (some files + a command to run), your PC does the thing, and back come the logs plus whatever your machine built — binary, test output, the whole deal.

No API keys, no account tokens, no weird setup. Just git and a tiny plugin. ✨

## Getting it installed (takes like a minute)

1. Hit `Win+R`, paste this, and smash Enter:
   ```
   %APPDATA%\ai.larpcode.desktop\xdg\config\opencode
   ```
   See a file called `service-prod` in there? Totally normal, that's just LarpCode's own stuff — leave it be.
2. Open `opencode.json` in that folder (if it's not there yet, no stress — just make a new file with that name) and pop this in:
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
   Got other settings in the file already? Sweet, keep those — just tack on the `"plugins"` part. On Linux/macOS the file lives at `~/.config/opencode/opencode.json` instead.
3. Fully quit LarpCode (yep, grab the tray icon too), fire it back up, and you're in. 🎉

## Putting it to work

Hop into a fresh chat and just talk to it like a person:

- `Run arena_status` — quick sanity check that the plugin's alive and awake.
- `Pick up pending tasks` — go grab whatever jobs Arena left on the repo, run 'em here, send the results back home.
- `Build my project at C:\path\to\project` — wraps up a local folder and builds it right here.
- `Pick up tasks from https://github.com/you/other-repo.git` — same flow, different repo. Works with any of yours, no sweat.

## How a job actually works

Arena leaves a little job file on a branch called `arena/tasks`. Your PC picks it up, runs it, and pushes the results back to `arena/results` on the same repo. Boom, loop closed.

A job looks something like this:

```json
{
  "id": "build-hello",
  "mode": "build",
  "command": ["cargo", "build", "--release"],
  "artifacts": ["target/release/*"],
  "files": [{ "path": "src/main.rs", "encoding": "base64", "data": "…" }]
}
```

In normal-human terms: *"here's the code, run this command, bring me back these files."* What comes back is the exit code, the log, anything that changed, and the outputs you asked for. Neat, right?

## Quick word on safety 🔒

- Nothing runs unless you switch `allowExec` on — your call.
- `allowAny: true` is the big one: it means *any* program inside a job can run on your PC. That's the whole point (Arena enlists your machine!), but it does mean you should only point `repo` at repos you actually trust.
- Every job runs in its own throwaway folder, with a cleaned-up environment and a time limit. No mess left behind.

## For the curious / devs

You only need Node 20+ if you want to run the test suite — the plugin itself just rides along inside LarpCode, zero dependencies, nothing to install:

```sh
npm test
```

The layout's dead simple: `plugin/` is the LarpCode/OpenCode plugin, `src/core.mjs` is what actually runs the jobs, `src/git-transport.mjs` handles fetching jobs and pushing results, and `test/` is the tests.

That's the whole thing. Go build something cool. 🚀
