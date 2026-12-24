import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  validateTask,
  parseTaskJson,
  isAllowed,
  parseAllowCommand,
  detectBuildFromPaths,
  executeTask,
  serializeResult,
  encodeFilesFromDir,
} from "../src/core.mjs"

const b64 = (s) => Buffer.from(s, "utf8").toString("base64")
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "arena-ext-"))

test("validateTask: rejects traversal, absolute paths, missing command, bad mode", () => {
  assert.throws(
    () => validateTask({ id: "x", mode: "build", command: ["node", "a.js"], files: [{ path: "../evil.js", data: b64("x") }] }),
    /\.\./,
  )
  assert.throws(
    () => validateTask({ id: "x", mode: "build", command: ["node", "a.js"], files: [{ path: "/etc/passwd", data: b64("x") }] }),
    /absolute/,
  )
  assert.throws(() => validateTask({ id: "x", mode: "build" }), /task\.command: required/)
  assert.throws(() => validateTask({ id: "x", mode: "bogus", command: ["node"] }), /task\.mode/)
  assert.throws(() => validateTask({ id: "bad id!", mode: "plan" }), /task\.id/)
  assert.throws(() => parseTaskJson("{not json"), /parse failed/)
  assert.throws(
    () => validateTask({ id: "x", mode: "build", command: ["cargo", "test"], files: [{ path: "a.txt", data: "!!not-base64!!" }] }),
    /invalid base64/,
  )
})

test("allowlist is argv-prefix based and program-exact", () => {
  const allow = [["cargo", "test"], ["node", "--version"]]
  assert.equal(isAllowed(["cargo", "test", "--release"], allow), true)
  assert.equal(isAllowed(["cargo", "build"], allow), false)
  assert.equal(isAllowed(["node", "--version"], allow), true)
  assert.equal(isAllowed(["node", "-e", "process.exit(0)"], allow), false)
  assert.equal(isAllowed(["cargo-test"], allow), false)
  assert.deepEqual(parseAllowCommand("cargo test --release"), ["cargo", "test", "--release"])
  assert.throws(() => parseAllowCommand("   "), /non-empty/)
})

test("detectBuildFromPaths: cargo / go / node heuristics", () => {
  assert.deepEqual(detectBuildFromPaths(["Cargo.toml", "src/main.rs"]).command, ["cargo", "build", "--release"])
  assert.deepEqual(detectBuildFromPaths(["go.mod", "main.go"]).command, ["go", "build", "./..."])
  assert.deepEqual(detectBuildFromPaths(["package.json"]).command, ["npm", "test"])
  assert.equal(detectBuildFromPaths(["README.md"]).command, null)
})

test("executeTask: payload build returns artifact + changed files (the 'compile this for me' loop)", async () => {
  const dir = tmp()
  const buildScript = [
    'import fs from "node:fs";',
    'fs.mkdirSync("dist", { recursive: true });',
    'fs.writeFileSync("dist/hello.txt", "compiled-by-local-machine\\n");',
    'fs.writeFileSync("src/msg.txt", "changed by the build\\n");',
    'console.log("build ok");',
  ].join("\n")
  const task = {
    id: "build-hello",
    title: "compile hello",
    mode: "build",
    command: ["node", "build.mjs"],
    artifacts: ["dist/*"],
    files: [
      { path: "build.mjs", encoding: "base64", data: b64(buildScript) },
      { path: "src/msg.txt", encoding: "base64", data: b64("original\n") },
    ],
  }
  const result = await executeTask(task, {
    runsDir: path.join(dir, "runs"),
    allowExec: true,
    allowlist: [["node", "build.mjs"]],
  })
  assert.equal(result.status, "ok")
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /build ok/)
  assert.equal(result.artifacts.length, 1)
  assert.equal(result.artifacts[0].path, "dist/hello.txt")
  assert.equal(Buffer.from(result.artifacts[0].data, "base64").toString(), "compiled-by-local-machine\n")
  const changed = result.changedFiles.find((c) => c.path === "src/msg.txt")
  assert.ok(changed, "src/msg.txt should be reported changed")
  assert.equal(Buffer.from(changed.data, "base64").toString(), "changed by the build\n")
  // serializeResult strips local paths before anything leaves the machine
  const wire = serializeResult(result)
  assert.equal(wire.artifacts[0].localPath, undefined)
  assert.ok(!JSON.stringify(wire).includes(dir), "no absolute local paths on the wire")
})

test("executeTask: blocked without --allow-exec, rejected off-allowlist, plan runs nothing", async () => {
  const dir = tmp()
  const task = {
    id: "t1",
    mode: "build",
    command: ["node", "-e", "console.log(1)"],
    files: [{ path: "a.txt", encoding: "base64", data: b64("hi") }],
  }
  const blocked = await executeTask(task, { runsDir: path.join(dir, "r1"), allowExec: false, allowlist: [["node"]] })
  assert.equal(blocked.status, "blocked")

  const rejected = await executeTask(task, { runsDir: path.join(dir, "r2"), allowExec: true, allowlist: [["cargo", "test"]] })
  assert.equal(rejected.status, "rejected")
  assert.match(rejected.stderr, /not on this machine's allowlist/)

  const plan = await executeTask({ ...task, id: "t2", mode: "plan" }, { runsDir: path.join(dir, "r3") })
  assert.equal(plan.status, "plan")
})

test("executeTask: timeout kills the process and reports failed", async () => {
  const dir = tmp()
  const task = {
    id: "slow",
    mode: "shell",
    command: ["node", "-e", "setTimeout(()=>{}, 30000)"],
    timeout: 1,
    files: [],
  }
  const result = await executeTask(task, {
    runsDir: path.join(dir, "runs"),
    allowExec: true,
    allowlist: [["node", "-e"]],
  })
  assert.equal(result.status, "failed")
  assert.match(result.stderr, /timed out/)
})

test("encodeFilesFromDir: bundles a tree, skips build dirs", () => {
  const dir = tmp()
  fs.mkdirSync(path.join(dir, "src"), { recursive: true })
  fs.mkdirSync(path.join(dir, "target", "release"), { recursive: true })
  fs.writeFileSync(path.join(dir, "Cargo.toml"), "[package]\n")
  fs.writeFileSync(path.join(dir, "src", "main.rs"), "fn main() {}\n")
  fs.writeFileSync(path.join(dir, "target", "release", "app"), "binary")
  const files = encodeFilesFromDir(dir)
  assert.deepEqual(files.map((f) => f.path), ["Cargo.toml", "src/main.rs"])
  assert.equal(Buffer.from(files[1].data, "base64").toString(), "fn main() {}\n")
})

test("allowlist wildcard entry [\"*\"] allows any program (allowAny mode)", () => {
  assert.equal(isAllowed(["anything", "--flag"], [["*"]]), true)
  assert.equal(isAllowed(["cargo", "whatever"], [["cargo", "test"], ["*"]]), true)
  assert.equal(isAllowed(["anything"], []), false)
  assert.equal(isAllowed(["anything"], [["cargo"]]), false)
})
