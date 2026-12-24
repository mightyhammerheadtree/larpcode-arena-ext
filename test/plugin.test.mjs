import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { TOOL_DEFS } from "../plugin/shared.mjs"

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
