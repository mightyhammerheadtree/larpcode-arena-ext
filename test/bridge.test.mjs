import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const BRIDGE = path.join(ROOT, "src", "bridge.mjs")
const b64 = (s) => Buffer.from(s, "utf8").toString("base64")
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "arena-bridge-test-"))
const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout
}

function sampleTask() {
  const buildScript = [
    'import fs from "node:fs";',
    'fs.mkdirSync("dist", { recursive: true });',
    'fs.writeFileSync("dist/out.txt", "artifact-bytes\\n");',
    'console.log("compiled");',
  ].join("\n")
  return {
    version: 1,
    id: "build-sample",
    title: "compile the sample",
    mode: "build",
    command: ["node", "build.mjs"],
    artifacts: ["dist/*"],
    files: [
      { path: "build.mjs", encoding: "base64", data: b64(buildScript) },
      { path: "src/input.txt", encoding: "base64", data: b64("input\n") },
    ],
  }
}

function runBridge(args) {
  const r = spawnSync(process.execPath, [BRIDGE, ...args], { cwd: ROOT, encoding: "utf8", timeout: 120000 })
  return r
}

// Async variant: required when the test process itself hosts a server the
// bridge must talk to (spawnSync would block its event loop -> deadlock).
function runBridgeAsync(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [BRIDGE, ...args], { cwd: ROOT })
    let stdout = "", stderr = ""
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("bridge timed out")) }, 60000)
    proc.stdout.on("data", (d) => (stdout += d))
    proc.stderr.on("data", (d) => (stderr += d))
    proc.on("error", (e) => { clearTimeout(timer); reject(e) })
    proc.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}

test("git transport, full loop: task pushed on arena/tasks -> bridge builds -> result + artifact on arena/results", () => {
  const dir = tmp()
  const remote = path.join(dir, "remote.git")
  git(["init", "--bare", "-b", "main", remote], dir)

  // "Arena side": seed clone writes a task bundle and pushes the tasks branch.
  const seed = path.join(dir, "seed")
  git(["clone", remote, seed], dir)
  git(["checkout", "--orphan", "arena/tasks"], seed)
  fs.mkdirSync(path.join(seed, ".arena", "tasks"), { recursive: true })
  fs.writeFileSync(path.join(seed, ".arena", "tasks", "build-sample.json"), JSON.stringify(sampleTask(), null, 2))
  git(["add", "-A"], seed)
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "task: build-sample"], seed)
  git(["push", "origin", "HEAD:refs/heads/arena/tasks"], seed)

  // "Local machine": bridge picks it up, compiles, pushes results back.
  const r = runBridge([
    "once", "--repo", remote,
    "--work-dir", path.join(dir, "bridge-work"),
    "--allow-exec", "--allow-command", "node build.mjs",
  ])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  assert.match(r.stdout, /build-sample.*build/)

  // Verify from a fresh clone of the results branch.
  const verify = path.join(dir, "verify")
  git(["clone", "--branch", "arena/results", remote, verify], dir)
  const resultJson = JSON.parse(fs.readFileSync(path.join(verify, ".arena/results/build-sample/result.json"), "utf8"))
  assert.equal(resultJson.status, "ok")
  assert.equal(resultJson.exitCode, 0)
  const artifact = fs.readFileSync(path.join(verify, ".arena/results/build-sample/artifacts/dist/out.txt"), "utf8")
  assert.equal(artifact, "artifact-bytes\n")
  const md = fs.readFileSync(path.join(verify, ".arena/results/build-sample/result.md"), "utf8")
  assert.match(md, /status: ok/)

  // Second pass: task already done, bridge must not re-run / re-push.
  const again = runBridge([
    "once", "--repo", remote,
    "--work-dir", path.join(dir, "bridge-work"),
    "--allow-exec", "--allow-command", "node build.mjs",
  ])
  assert.equal(again.status, 0, again.stderr + again.stdout)
})

test("git transport: without --allow-exec the task stays pending (no result pushed)", () => {
  const dir = tmp()
  const remote = path.join(dir, "remote.git")
  git(["init", "--bare", "-b", "main", remote], dir)
  const seed = path.join(dir, "seed")
  git(["clone", remote, seed], dir)
  git(["checkout", "--orphan", "arena/tasks"], seed)
  fs.mkdirSync(path.join(seed, ".arena", "tasks"), { recursive: true })
  fs.writeFileSync(path.join(seed, ".arena", "tasks", "build-sample.json"), JSON.stringify(sampleTask()))
  git(["add", "-A"], seed)
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "task"], seed)
  git(["push", "origin", "HEAD:refs/heads/arena/tasks"], seed)

  const r = runBridge(["once", "--repo", remote, "--work-dir", path.join(dir, "w")])
  assert.equal(r.status, 0, r.stderr + r.stdout)
  const branches = git(["branch", "-a"], seed)
  assert.ok(!branches.includes("arena/results"), "no results branch should exist")
})

test("https poll transport against a mock relay", async () => {
  const dir = tmp()
  let served = false
  let posted = null
  const relay = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/tasks") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ tasks: served ? [] : [sampleTask()] }))
      served = true
    } else if (req.method === "POST" && req.url === "/tasks/build-sample/result") {
      let body = ""
      req.on("data", (c) => (body += c))
      req.on("end", () => {
        posted = JSON.parse(body)
        res.writeHead(200).end("{}")
      })
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise((r) => relay.listen(0, "127.0.0.1", r))
  const port = relay.address().port
  try {
    const r = await runBridgeAsync([
      "once", "--poll-url", `http://127.0.0.1:${port}`,
      "--work-dir", path.join(dir, "w"),
      "--allow-exec", "--allow-command", "node build.mjs",
    ])
    assert.equal(r.status, 0, r.stderr + r.stdout)
    assert.ok(posted, "relay should have received the result")
    assert.equal(posted.status, "ok")
    assert.equal(Buffer.from(posted.artifacts[0].data, "base64").toString(), "artifact-bytes\n")
  } finally {
    relay.close()
  }
})

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, "127.0.0.1", r))
  const p = s.address().port
  await new Promise((r) => s.close(r))
  return p
}

test("web UI transport (no git): page serves, /api/run executes an allowlisted task", async () => {
  const dir = tmp()
  const port = await freePort()
  const proc = spawn(process.execPath, [
    BRIDGE, "ui", "--port", String(port), "--host", "127.0.0.1",
    "--work-dir", path.join(dir, "w"),
    "--allow-exec", "--allow-command", "node build.mjs",
  ], { cwd: ROOT })
  try {
    // wait for readiness
    let up = false
    for (let i = 0; i < 50 && !up; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`)
        up = r.ok
      } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 200))
    }
    assert.ok(up, "UI server did not come up")
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    assert.match(page, /arena-bridge/)
    const res = await fetch(`http://127.0.0.1:${port}/api/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(sampleTask()),
    })
    const result = await res.json()
    assert.equal(result.status, "ok")
    assert.equal(Buffer.from(result.artifacts[0].data, "base64").toString(), "artifact-bytes\n")
  } finally {
    proc.kill("SIGKILL")
  }
})

test("git transport: one workDir serves multiple repos without cross-talk", async () => {
  const { gitPass } = await import("../src/git-transport.mjs")
  const dir = tmp()
  const workDir = path.join(dir, "shared-work")
  const seedRemote = (name, id) => {
    const remote = path.join(dir, `${name}.git`)
    git(["init", "--bare", "-b", "main", remote], dir)
    const seed = path.join(dir, `seed-${name}`)
    git(["clone", remote, seed], dir)
    git(["checkout", "--orphan", "arena/tasks"], seed)
    fs.mkdirSync(path.join(seed, ".arena", "tasks"), { recursive: true })
    fs.writeFileSync(path.join(seed, ".arena", "tasks", `${id}.json`), JSON.stringify({ ...sampleTask(), id }))
    git(["add", "-A"], seed)
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "task"], seed)
    git(["push", "origin", "HEAD:refs/heads/arena/tasks"], seed)
    return remote
  }
  const r1 = seedRemote("one", "build-one")
  const r2 = seedRemote("two", "build-two")
  const base = { workDir, runsDir: path.join(workDir, "runs"), allowExec: true, allowlist: [["node", "build.mjs"]], log: () => {} }
  await gitPass({ ...base, repo: r1 })
  await gitPass({ ...base, repo: r2 })
  // Each remote got only its own result (no wrong-remote push from a shared clone)
  const tree1 = git(["--git-dir", r1, "ls-tree", "-r", "--name-only", "arena/results"], dir)
  const tree2 = git(["--git-dir", r2, "ls-tree", "-r", "--name-only", "arena/results"], dir)
  assert.match(tree1, /build-one\/artifacts\/dist\/out\.txt/)
  assert.doesNotMatch(tree1, /build-two/)
  assert.match(tree2, /build-two\/artifacts\/dist\/out\.txt/)
  assert.doesNotMatch(tree2, /build-one/)
})
