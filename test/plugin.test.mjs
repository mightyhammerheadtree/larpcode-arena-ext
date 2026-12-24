import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { TOOL_DEFS, setPluginOptions } from "../plugin/shared.mjs"

const b64 = (s) => Buffer.from(s, "utf8").toString("base64")
const byName = (n) => TOOL_DEFS.find((d) => d.name === n)

test("plugin tools: arena_run_task executes a bundle when env gates allow it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  process.env.ARENA_BRIDGE_ALLOW_EXEC = "1"
  process.env.ARENA_BRIDGE_ALLOW_COMMANDS = "node build.mjs"
  delete process.env.ARENA_BRIDGE_RUNS_DIR
  const script = 'import fs from "node:fs"; fs.mkdirSync("dist",{recursive:true}); fs.writeFileSync("dist/x.txt","hi\\n"); console.log("ok-build");\n'
  const task = {
    id: "plug-build",
    mode: "build",
    command: ["node", "build.mjs"],
    artifacts: ["dist/*"],
    files: [{ path: "build.mjs", encoding: "base64", data: b64(script) }],
  }
  const out = await byName("arena_run_task").run({ task_json: JSON.stringify(task) }, dir)
  assert.match(out, /plug-build: ok/)
  assert.match(out, /dist\/x\.txt/)
  const status = await byName("arena_status").run({}, dir)
  assert.match(status, /plug-build/)
  assert.match(status, /allowExec=true/)
})

test("plugin tools: arena_run_task reports blocked when env gate is off", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  process.env.ARENA_BRIDGE_ALLOW_EXEC = "0"
  const task = { id: "plug-blocked", mode: "build", command: ["node", "build.mjs"], files: [] }
  const out = await byName("arena_run_task").run({ task_json: JSON.stringify(task) }, dir)
  assert.match(out, /plug-blocked: blocked/)
})

test("plugin tools: arena_new_task packages a Rust-shaped dir and detects cargo build", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  fs.mkdirSync(path.join(dir, "src"), { recursive: true })
  fs.writeFileSync(path.join(dir, "Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n")
  fs.writeFileSync(path.join(dir, "src", "main.rs"), "fn main() { println!(\"hi\"); }\n")
  const out = await byName("arena_new_task").run({ id: "rust-demo", from_dir: ".", detect: true }, dir)
  assert.match(out, /rust-demo\.json/)
  const bundle = JSON.parse(fs.readFileSync(path.join(dir, ".arena", "tasks", "rust-demo.json"), "utf8"))
  assert.deepEqual(bundle.command, ["cargo", "build", "--release"])
  assert.deepEqual(bundle.artifacts, ["target/release/*"])
  assert.equal(Buffer.from(bundle.files.find((f) => f.path === "src/main.rs").data, "base64").toString(), "fn main() { println!(\"hi\"); }\n")
})

const gitSync = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  return r.stdout
}

function sampleBundle() {
  const script = 'import fs from "node:fs"; fs.mkdirSync("dist",{recursive:true}); fs.writeFileSync("dist/out.txt","artifact-bytes\\n"); console.log("compiled");\n'
  return {
    version: 1,
    id: "build-sample",
    title: "compile the sample",
    mode: "build",
    command: ["node", "build.mjs"],
    artifacts: ["dist/*"],
    files: [{ path: "build.mjs", encoding: "base64", data: b64(script) }],
  }
}

test("plugin options: allowExec/allowCommands from config options work without env vars", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  process.env.ARENA_BRIDGE_ALLOW_EXEC = "0"
  process.env.ARENA_BRIDGE_ALLOW_COMMANDS = ""
  setPluginOptions({ allowExec: true, allowCommands: ["node build.mjs"] })
  try {
    const out = await byName("arena_run_task").run({ task_json: JSON.stringify(sampleBundle()) }, dir)
    assert.match(out, /build-sample: ok/)
    const status = await byName("arena_status").run({}, dir)
    assert.match(status, /allowExec=true/)
  } finally {
    setPluginOptions({})
  }
})

test("plugin arena_bridge_once: fetches task from bare remote, builds, pushes result + artifact", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  const remote = path.join(dir, "remote.git")
  gitSync(["init", "--bare", "-b", "main", remote], dir)
  const seed = path.join(dir, "seed")
  gitSync(["clone", remote, seed], dir)
  gitSync(["checkout", "--orphan", "arena/tasks"], seed)
  fs.mkdirSync(path.join(seed, ".arena", "tasks"), { recursive: true })
  fs.writeFileSync(path.join(seed, ".arena", "tasks", "build-sample.json"), JSON.stringify(sampleBundle()))
  gitSync(["add", "-A"], seed)
  gitSync(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "task"], seed)
  gitSync(["push", "origin", "HEAD:refs/heads/arena/tasks"], seed)

  process.env.ARENA_BRIDGE_ALLOW_EXEC = "0"
  setPluginOptions({ allowExec: true, allowCommands: ["node build.mjs"] })
  try {
    const workDir = path.join(dir, "work")
    fs.mkdirSync(workDir, { recursive: true })
    const out = await byName("arena_bridge_once").run({ repo: remote }, workDir)
    assert.match(out, /build-sample \(build\)/)
    assert.match(out, /build-sample=ok/)
    const artifact = gitSync(["--git-dir", remote, "show", "arena/results:.arena/results/build-sample/artifacts/dist/out.txt"], dir)
    assert.equal(artifact, "artifact-bytes\n")
  } finally {
    setPluginOptions({})
  }
})

test("plugin options: allowAny lets an arbitrary bundled program run (opt-in)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  process.env.ARENA_BRIDGE_ALLOW_EXEC = "0"
  process.env.ARENA_BRIDGE_ALLOW_COMMANDS = ""
  setPluginOptions({ allowExec: true, allowAny: true })
  try {
    const task = {
      id: "plug-any",
      mode: "shell",
      command: ["node", "-e", "console.log('ran-anything')"],
      files: [],
    }
    const out = await byName("arena_run_task").run({ task_json: JSON.stringify(task) }, dir)
    assert.match(out, /plug-any: ok/)
    assert.match(out, /ran-anything/)
  } finally {
    setPluginOptions({})
  }
})

test("git transport via plugin: one workDir serves multiple repos without cross-talk", async () => {
  const { gitPass } = await import("../src/git-transport.mjs")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  const workDir = path.join(dir, "shared-work")
  const seedRemote = (name, id) => {
    const remote = path.join(dir, `${name}.git`)
    gitSync(["init", "--bare", "-b", "main", remote], dir)
    const seed = path.join(dir, `seed-${name}`)
    gitSync(["clone", remote, seed], dir)
    gitSync(["checkout", "--orphan", "arena/tasks"], seed)
    fs.mkdirSync(path.join(seed, ".arena", "tasks"), { recursive: true })
    fs.writeFileSync(path.join(seed, ".arena", "tasks", `${id}.json`), JSON.stringify({ ...sampleBundle(), id }))
    gitSync(["add", "-A"], seed)
    gitSync(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "task"], seed)
    gitSync(["push", "origin", "HEAD:refs/heads/arena/tasks"], seed)
    return remote
  }
  const r1 = seedRemote("one", "build-one")
  const r2 = seedRemote("two", "build-two")
  const base = { workDir, runsDir: path.join(workDir, "runs"), allowExec: true, allowlist: [["node", "build.mjs"]], log: () => {} }
  await gitPass({ ...base, repo: r1 })
  await gitPass({ ...base, repo: r2 })
  const tree1 = gitSync(["--git-dir", r1, "ls-tree", "-r", "--name-only", "arena/results"], dir)
  const tree2 = gitSync(["--git-dir", r2, "ls-tree", "-r", "--name-only", "arena/results"], dir)
  assert.match(tree1, /build-one\/artifacts\/dist\/out\.txt/)
  assert.doesNotMatch(tree1, /build-two/)
  assert.match(tree2, /build-two\/artifacts\/dist\/out\.txt/)
  assert.doesNotMatch(tree2, /build-one/)
})

test("plugin options: falls back to reading this plugin's entry from opencode.json", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-plugin-"))
  const xdg = path.join(dir, "xdg")
  fs.mkdirSync(path.join(xdg, "opencode"), { recursive: true })
  // jsonc-ish: comment + trailing comma must not break the fallback parser
  fs.writeFileSync(
    path.join(xdg, "opencode", "opencode.json"),
    `{
      // user config
      "plugins": [{
        "package": "github:mightyhammerheadtree/larpcode-arena-ext#main",
        "options": { "allowExec": true, "allowAny": true, "repo": "https://example.invalid/repo.git", },
      }],
    }`,
  )
  const saved = { xdg: process.env.XDG_CONFIG_HOME, oc: process.env.OPENCODE_CONFIG, exec: process.env.ARENA_BRIDGE_ALLOW_EXEC }
  process.env.XDG_CONFIG_HOME = xdg
  delete process.env.OPENCODE_CONFIG
  delete process.env.ARENA_BRIDGE_ALLOW_EXEC
  setPluginOptions({})
  try {
    const status = await byName("arena_status").run({}, dir)
    assert.match(status, /allowExec=true \(plugin options \(config file/)
    assert.match(status, /example\.invalid\/repo\.git/)
    assert.match(status, /pluginVersion=0\.2\.0/)
    // allowAny arrived via the config file too: arbitrary program runs
    const task = { id: "plug-any-file", mode: "shell", command: ["node", "-e", "console.log('via-config-file')"], files: [] }
    const out = await byName("arena_run_task").run({ task_json: JSON.stringify(task) }, dir)
    assert.match(out, /plug-any-file: ok/)
  } finally {
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved.xdg
    if (saved.oc !== undefined) process.env.OPENCODE_CONFIG = saved.oc
    if (saved.exec !== undefined) process.env.ARENA_BRIDGE_ALLOW_EXEC = saved.exec
    setPluginOptions({})
  }
})
