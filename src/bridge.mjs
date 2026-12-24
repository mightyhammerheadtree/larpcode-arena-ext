#!/usr/bin/env node
// arena-bridge: moves task bundles between an Arena-side agent and a local
// machine, and executes them there (compile Rust/Go/Node, run tests, ...).
//
// Transports (the executor is identical for all of them):
//   git    --repo <url|path>   tasks on a branch, results pushed back. Needs git.
//   poll   --poll-url <url>    GET {url}/tasks, POST {url}/tasks/<id>/result.
//                              Needs any tiny relay you control. No git needed.
//   ui     (command `ui`)      local web page on 127.0.0.1: drag-and-drop a
//                              task bundle, download the result bundle.
//                              No git, no server, nothing leaves the machine.
//
// Execution is OFF unless --allow-exec is passed, and shell/build commands
// must additionally match the --allow-command allowlist. See README.md.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  executeTask,
  serializeResult,
  renderResultMd,
  parseAllowCommand,
  parseTaskJson,
  validateTask,
  BUNDLE_ARTIFACT_CAP,
} from "./core.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function parseArgs(argv) {
  const cmd = argv[0]
  const opts = { command: cmd, allowCommands: [] }
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    const next = () => {
      if (i + 1 >= rest.length) throw new Error(`missing value for ${a}`)
      return rest[++i]
    }
    switch (a) {
      case "--repo": opts.repo = next(); break
      case "--poll-url": opts.pollUrl = next().replace(/\/$/, ""); break
      case "--work-dir": opts.workDir = next(); break
      case "--runs-dir": opts.runsDir = next(); break
      case "--interval": opts.interval = Number(next()); break
      case "--tasks-branch": opts.tasksBranch = next(); break
      case "--results-branch": opts.resultsBranch = next(); break
      case "--timeout": opts.timeoutCapSec = Number(next()); break
      case "--agent-bin": opts.agentBin = next(); break
      case "--allow-exec": opts.allowExec = true; break
      case "--allow-command": opts.allowCommands.push(parseAllowCommand(next())); break
      case "--allowlist-file": {
        const arr = JSON.parse(fs.readFileSync(next(), "utf8"))
        if (!Array.isArray(arr)) throw new Error("--allowlist-file: expected a JSON array of argv arrays")
        for (const e of arr) opts.allowCommands.push(e)
        break
      }
      case "--port": opts.port = Number(next()); break
      case "--host": opts.host = next(); break
      case "--report-blocked": opts.reportBlocked = true; break
      case "--help": case "-h": opts.help = true; break
      default: throw new Error(`unknown argument: ${a}`)
    }
  }
  return opts
}

function defaults(opts) {
  opts.tasksBranch ??= "arena/tasks"
  opts.resultsBranch ??= "arena/results"
  opts.interval ??= 20
  opts.agentBin ??= process.env.ARENA_BRIDGE_AGENT_BIN ?? "larpcode"
  opts.allowExec ??= process.env.ARENA_BRIDGE_ALLOW_EXEC === "1"
  opts.reportBlocked ??= process.env.ARENA_BRIDGE_REPORT_BLOCKED === "1"
  opts.workDir ??= path.join(process.cwd(), ".arena-bridge")
  opts.runsDir ??= path.join(opts.workDir, "runs")
  opts.host ??= "127.0.0.1"
  opts.port ??= 4317
  if (process.env.ARENA_BRIDGE_ALLOW_COMMANDS && opts.allowCommands.length === 0) {
    for (const s of process.env.ARENA_BRIDGE_ALLOW_COMMANDS.split(";").map((x) => x.trim()).filter(Boolean)) {
      opts.allowCommands.push(parseAllowCommand(s))
    }
  }
  return opts
}

function execOpts(opts) {
  return {
    runsDir: opts.runsDir,
    allowlist: opts.allowCommands,
    allowExec: opts.allowExec,
    agentBin: opts.agentBin,
    timeoutCapSec: opts.timeoutCapSec,
  }
}

const log = (...a) => console.log("[arena-bridge]", ...a)

// ---------------------------------------------------------------------------
// git transport (uses plumbing so no checkout juggling; results are pushed
// as a tree built in a temporary index – the user's own checkout is untouched)
// ---------------------------------------------------------------------------

function git(args, { cwd, input, env } = {}) {
  const r = spawnSync("git", args, {
    cwd,
    input,
    env: { ...process.env, ...(env ?? {}) },
    maxBuffer: 256 * 1024 * 1024,
  })
  if (r.status !== 0) {
    const err = r.error ? r.error.message : (r.stderr?.toString("utf8") ?? "").trim()
    throw new Error(`git ${args.join(" ")} failed: ${err}`)
  }
  return r.stdout
}

function gitOk(args, opts) {
  try {
    git(args, opts)
    return true
  } catch {
    return false
  }
}

function ensureClone(dir, repo) {
  if (fs.existsSync(path.join(dir, ".git"))) {
    git(["fetch", "--prune", "origin"], { cwd: dir })
  } else {
    fs.mkdirSync(path.dirname(dir), { recursive: true })
    git(["clone", "--no-checkout", repo, dir], {})
  }
  return dir
}

function listTree(repoDir, ref, prefix) {
  if (!gitOk(["rev-parse", "--verify", "--quiet", ref], { cwd: repoDir })) return []
  const out = git(["ls-tree", "-r", "--name-only", ref, "--", prefix], { cwd: repoDir }).toString("utf8")
  return out.split("\n").map((s) => s.trim()).filter(Boolean)
}

function showFile(repoDir, ref, p) {
  return git(["show", `${ref}:${p}`], { cwd: repoDir })
}

async function gitPass(opts) {
  const repoDir = ensureClone(path.join(opts.workDir, "clone"), opts.repo)
  const tasksRef = `origin/${opts.tasksBranch}`
  const resultsRef = `origin/${opts.resultsBranch}`
  if (!gitOk(["rev-parse", "--verify", "--quiet", tasksRef], { cwd: repoDir })) {
    log(`no tasks branch yet (${opts.tasksBranch}); nothing to do`)
    return 0
  }
  const doneIds = new Set(
    listTree(repoDir, resultsRef, ".arena/results")
      .map((p) => p.split("/")[2])
      .filter(Boolean),
  )
  const taskPaths = listTree(repoDir, tasksRef, ".arena/tasks").filter((p) => p.endsWith(".json"))
  let ran = 0
  for (const tp of taskPaths) {
    let task
    try {
      task = parseTaskJson(showFile(repoDir, tasksRef, tp).toString("utf8"))
    } catch (e) {
      log(`skipping invalid task ${tp}: ${e.message}`)
      continue
    }
    if (doneIds.has(task.id)) continue
    log(`task ${task.id} (${task.mode})${task.command ? " " + task.command.join(" ") : ""}`)
    const result = await executeTask(task, execOpts(opts))
    log(`  -> ${result.status}${result.artifacts.length ? `, ${result.artifacts.length} artifact(s)` : ""}`)
    if ((result.status === "blocked" || result.status === "rejected") && !opts.reportBlocked) {
      // Default: do NOT mark the task done. The user can fix flags/allowlist
      // and the same task runs again. Opt in with --report-blocked to write
      // blocked/rejected results back (visible to the Arena side either way
      // via `status` output locally).
      log("  (not reported back; enable --allow-exec / fix allowlist, or pass --report-blocked)")
      continue
    }
    pushResult(repoDir, opts, result)
    ran++
  }
  return ran
}

function pushResult(repoDir, opts, result) {
  const indexFile = path.join(opts.workDir, `index-${process.pid}.tmp`)
  const env = { GIT_INDEX_FILE: indexFile }
  const prefix = `.arena/results/${result.id}`
  const upd = (buf, p) => {
    const sha = git(["hash-object", "-w", "--stdin"], { cwd: repoDir, input: buf }).toString("utf8").trim()
    git(["update-index", "--add", "--cacheinfo", `100644,${sha},${p}`], { cwd: repoDir, env })
  }
  try {
    if (gitOk(["rev-parse", "--verify", "--quiet", `origin/${opts.resultsBranch}`], { cwd: repoDir })) {
      git(["read-tree", `origin/${opts.resultsBranch}`], { cwd: repoDir, env })
    } else if (fs.existsSync(indexFile)) {
      fs.rmSync(indexFile)
    }
    upd(Buffer.from(JSON.stringify(serializeResult(result), null, 2) + "\n"), `${prefix}/result.json`)
    upd(Buffer.from(renderResultMd(serializeResult(result))), `${prefix}/result.md`)
    for (const a of result.artifacts) {
      const buf = fs.readFileSync(a.localPath)
      upd(buf, `${prefix}/artifacts/${a.path}`)
    }
    const tree = git(["write-tree"], { cwd: repoDir, env }).toString("utf8").trim()
    const parentArgs = gitOk(["rev-parse", "--verify", "--quiet", `origin/${opts.resultsBranch}`], { cwd: repoDir })
      ? ["-p", `origin/${opts.resultsBranch}`]
      : []
    const commit = git(
      ["commit-tree", tree, ...parentArgs, "-m", `arena-bridge: result ${result.id} (${result.status})`],
      { cwd: repoDir, env: { ...env, GIT_AUTHOR_NAME: "arena-bridge", GIT_AUTHOR_EMAIL: "arena-bridge@localhost", GIT_COMMITTER_NAME: "arena-bridge", GIT_COMMITTER_EMAIL: "arena-bridge@localhost" } },
    ).toString("utf8").trim()
    git(["push", "origin", `${commit}:refs/heads/${opts.resultsBranch}`], { cwd: repoDir })
    log(`  pushed -> ${opts.resultsBranch}:${prefix}/`)
  } finally {
    if (fs.existsSync(indexFile)) fs.rmSync(indexFile)
  }
}

async function gitStatus(opts) {
  const repoDir = ensureClone(path.join(opts.workDir, "clone"), opts.repo)
  const tasksRef = `origin/${opts.tasksBranch}`
  const resultsRef = `origin/${opts.resultsBranch}`
  const done = new Set(listTree(repoDir, resultsRef, ".arena/results").map((p) => p.split("/")[2]).filter(Boolean))
  const tasks = listTree(repoDir, tasksRef, ".arena/tasks").filter((p) => p.endsWith(".json"))
  for (const tp of tasks) {
    let id = path.basename(tp, ".json")
    try { id = parseTaskJson(showFile(repoDir, tasksRef, tp).toString("utf8")).id } catch {}
    log(`${done.has(id) ? "done   " : "pending"} ${id}  (${tp})`)
  }
  if (!tasks.length) log("no tasks on branch (or branch does not exist yet)")
}

// ---------------------------------------------------------------------------
// HTTPS poll transport:  GET  {pollUrl}/tasks            -> {tasks:[...]} | [...]
//                        POST {pollUrl}/tasks/:id/result  <- serialized result
// ---------------------------------------------------------------------------

async function pollHeaders(opts) {
  const h = { "content-type": "application/json" }
  const tok = process.env.ARENA_BRIDGE_TOKEN
  if (tok) h["x-bridge-token"] = tok
  return h
}

async function pollPass(opts) {
  const res = await fetch(`${opts.pollUrl}/tasks`, { headers: await pollHeaders(opts) })
  if (!res.ok) throw new Error(`poll GET /tasks -> HTTP ${res.status}`)
  const body = await res.json()
  const tasks = Array.isArray(body) ? body : body.tasks
  if (!Array.isArray(tasks)) throw new Error("poll: expected {tasks:[...]} or [...] from GET /tasks")
  let ran = 0
  for (const raw of tasks) {
    const task = validateTask(raw)
    log(`task ${task.id} (${task.mode})${task.command ? " " + task.command.join(" ") : ""}`)
    const result = await executeTask(task, execOpts(opts))
    log(`  -> ${result.status}`)
    if ((result.status === "blocked" || result.status === "rejected") && !opts.reportBlocked) continue
    const post = await fetch(`${opts.pollUrl}/tasks/${encodeURIComponent(task.id)}/result`, {
      method: "POST",
      headers: await pollHeaders(opts),
      body: JSON.stringify(serializeResult(result)),
    })
    if (!post.ok) throw new Error(`poll POST result for ${task.id} -> HTTP ${post.status}`)
    ran++
  }
  return ran
}

// ---------------------------------------------------------------------------
// Web UI transport (no git, no relay): user drops a bundle file in the page.
// ---------------------------------------------------------------------------

const UI_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>arena-bridge</title>
<style>
body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:2rem auto;max-width:56rem;padding:0 1rem}
code,pre{background:#1d1d1d;border:1px solid #333;border-radius:6px}
pre{padding:.75rem;overflow:auto}
#drop{border:2px dashed #555;border-radius:10px;padding:2.5rem;text-align:center}
#drop.over{border-color:#8cf}
button{background:#2456a6;color:#fff;border:0;border-radius:6px;padding:.6rem 1.2rem;cursor:pointer}
.a{color:#9e9}
.b{color:#fa8}.r{color:#f88}
</style></head><body>
<h1>arena-bridge</h1>
<p>Drop a task bundle (<code>.json</code>) exported by the Arena side, or paste one below.
It runs <b>only</b> if this bridge was started with <code>--allow-exec</code> and the command is allowlisted.</p>
<div id="drop">drop task .json here<br><small>or use the picker</small><br>
<input type="file" id="file" accept=".json,application/json"></div>
<p><textarea id="ta" rows="8" style="width:100%" placeholder="…or paste task JSON"></textarea></p>
<button id="run">Run task</button>
<pre id="out">idle</pre>
<script>
let taskText="";
const drop=document.getElementById("drop"), out=document.getElementById("out"), ta=document.getElementById("ta");
drop.addEventListener("dragover",e=>{e.preventDefault();drop.classList.add("over")});
drop.addEventListener("dragleave",()=>drop.classList.remove("over"));
drop.addEventListener("drop",async e=>{e.preventDefault();drop.classList.remove("over");
  const f=e.dataTransfer.files[0]; if(!f)return; ta.value=await f.text();});
document.getElementById("file").addEventListener("change",async e=>{const f=e.target.files[0]; if(f) ta.value=await f.text();});
function download(name,text,type){const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([text],{type})); a.download=name; a.click();}
document.getElementById("run").addEventListener("click",async()=>{
  out.textContent="running…";
  try{
    const task=JSON.parse(ta.value);
    const r=await fetch("/api/run",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(task)});
    const res=await r.json();
    const cls=res.status==="ok"?"a":(res.status==="plan"?"b":"r");
    let extra="";
    for(const a of res.artifacts||[]) extra+="\\nartifact: "+a.path+" ("+a.size+" bytes, sha256 "+String(a.sha256).slice(0,12)+"…)"+(a.data?" [base64 in downloaded result]":" [too large to embed]");
    out.innerHTML='<span class="'+cls+'">'+res.status+'</span>  exit='+res.exitCode+"\\n"+(res.stderr||"")+"\\n"+(res.stdout||"")+extra;
    download("result-"+res.id+".json", JSON.stringify(res,null,2), "application/json");
  }catch(e){ out.textContent="error: "+e.message; }
});
fetch("/api/health").then(r=>r.json()).then(h=>{
  document.querySelector("p").innerHTML += "<br>bridge: allowExec=<b>"+h.allowExec+"</b>, allowlist=<code>"+JSON.stringify(h.allowlist)+"</code>";
}).catch(()=>{});
</script></body></html>`

function startUi(opts) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    try {
      if (req.method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(UI_HTML)
      } else if (req.method === "GET" && url.pathname === "/api/health") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          ok: true, allowExec: !!opts.allowExec, allowlist: opts.allowCommands, artifactEmbeddedCap: BUNDLE_ARTIFACT_CAP,
        }))
      } else if (req.method === "POST" && url.pathname === "/api/run") {
        let body = ""
        req.on("data", (c) => { body += c; if (body.length > 512 * 1024 * 1024) req.destroy() })
        req.on("end", async () => {
          try {
            const task = parseTaskJson(body)
            const result = await executeTask(task, execOpts(opts))
            res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(serializeResult(result)))
          } catch (e) {
            res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: e.message }))
          }
        })
      } else {
        res.writeHead(404).end("not found")
      }
    } catch (e) {
      res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: e.message }))
    }
  })
  server.listen(opts.port, opts.host, () => {
    log(`UI on http://${opts.host}:${opts.port}/  (allowExec=${!!opts.allowExec}, allowlist=${JSON.stringify(opts.allowCommands)})`)
    if (opts.host !== "127.0.0.1" && opts.host !== "localhost" && opts.host !== "::1") {
      log("WARNING: bound to a non-loopback address. Anyone who can reach it can submit tasks (still gated by --allow-exec + allowlist).")
    }
  })
  return server
}

// ---------------------------------------------------------------------------

function help() {
  console.log(`arena-bridge — run Arena-side task bundles on this machine

Usage:
  node src/bridge.mjs once|watch|status --repo <url|path> [options]   (git transport)
  node src/bridge.mjs once|watch --poll-url <url> [options]           (HTTPS poll transport)
  node src/bridge.mjs ui [--port 4317] [--host 127.0.0.1] [options]   (web UI, no git needed)

Options:
  --allow-exec                 actually execute tasks (default: write files, report "blocked")
  --allow-command "<argv...>"  allowlist prefix, repeatable. e.g. --allow-command "cargo test"
  --allowlist-file <file.json> JSON array of argv arrays
  --report-blocked             also send back blocked/rejected results (default: leave task pending)
  --work-dir <dir>             clones + runs live here (default ./.arena-bridge)
  --runs-dir <dir>
  --tasks-branch <branch>      default arena/tasks
  --results-branch <branch>    default arena/results
  --interval <sec>             watch poll interval (default 20)
  --timeout <sec>              per-task timeout cap
  --agent-bin <bin>            for mode "larpcode" (default: larpcode)
  --port / --host              ui server bind (default 127.0.0.1:4317)

Env: ARENA_BRIDGE_ALLOW_EXEC=1, ARENA_BRIDGE_ALLOW_COMMANDS="cargo test;go build",
     ARENA_BRIDGE_TOKEN=<shared token for poll transport>, ARENA_BRIDGE_AGENT_BIN=<bin>`)
}

async function main() {
  const opts = defaults(parseArgs(process.argv.slice(2)))
  if (opts.command === "--help" || opts.command === "-h") opts.help = true
  if (opts.help || !["once", "watch", "status", "ui"].includes(opts.command)) {
    if (opts.command && !opts.help) console.error(`unknown command: ${opts.command}\n`)
    help()
    process.exit(opts.help ? 0 : 2)
  }
  if (opts.command === "ui") {
    startUi(opts)
    return
  }
  const transport = opts.pollUrl ? "poll" : opts.repo ? "git" : null
  if (!transport) {
    console.error("error: pass --repo <url|path> (git) or --poll-url <url> (HTTPS poll)\n")
    help()
    process.exit(2)
  }
  log(`transport=${transport} allowExec=${!!opts.allowExec} allowlist=${JSON.stringify(opts.allowCommands)} runsDir=${opts.runsDir}`)
  const pass = transport === "git" ? gitPass : pollPass
  if (opts.command === "status") {
    if (transport !== "git") { console.error("status is only available for the git transport"); process.exit(2) }
    await gitStatus(opts)
    return
  }
  if (opts.command === "once") {
    await pass(opts)
    return
  }
  // watch
  for (;;) {
    try {
      await pass(opts)
    } catch (e) {
      log(`pass failed: ${e.message}`)
    }
    await sleep(Math.max(1, opts.interval) * 1000)
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((e) => {
    console.error("[arena-bridge] error:", e.message)
    process.exit(1)
  })
}
