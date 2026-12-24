// Core of larpcode-arena-ext: transport-free task bundles + executor.
//
// A *task bundle* is a single JSON document that describes work for the
// local machine: source files to materialize (base64), an argv command to
// run there (e.g. ["cargo","build","--release"]), or a prompt for a local
// `larpcode run`. Bundles travel over git, HTTPS polling, or a file the
// user drops into the local web UI — the executor does not care which.
//
// No Arena API key and no arena.ai session/token is used anywhere. The
// only credentials involved are whatever transport the user chose
// (their git remote, their relay URL token, or their own hands).

import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export const BUNDLE_VERSION = 1
export const DEFAULT_TIMEOUT_SEC = 600
export const OUTPUT_CAP = 256 * 1024 // bytes kept (tail) per stream
export const BUNDLE_ARTIFACT_CAP = 10 * 1024 * 1024 // base64-in-JSON cap
export const GIT_ARTIFACT_CAP = 100 * 1024 * 1024 // raw file in git results
export const CHANGED_FILE_CAP = 1 * 1024 * 1024 // per changed source file

const MODES = new Set(["build", "shell", "larpcode", "plan"])

export function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex")
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function assertSafeRelPath(p, what = "path") {
  if (typeof p !== "string" || !p) throw new Error(`${what}: empty path`)
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p)) throw new Error(`${what}: absolute paths are not allowed: ${p}`)
  const parts = p.split(/[\\/]/)
  if (parts.includes("..")) throw new Error(`${what}: '..' segments are not allowed: ${p}`)
  if (parts.some((s) => s === "")) throw new Error(`${what}: empty path segment: ${p}`)
  return p
}

function validateArgv(argv, what) {
  if (!Array.isArray(argv) || argv.length === 0) throw new Error(`${what}: must be a non-empty argv array`)
  for (const a of argv) {
    if (typeof a !== "string" || a.length === 0) throw new Error(`${what}: argv entries must be non-empty strings`)
    if (/[\0\r\n]/.test(a)) throw new Error(`${what}: argv entry contains control characters`)
  }
  return argv
}

/** Validate + normalize a task bundle. Throws Error with a readable message. */
export function validateTask(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("task: must be a JSON object")
  const id = raw.id
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new Error("task.id: required, 1-128 chars of [A-Za-z0-9._-]")
  }
  const mode = raw.mode ?? "build"
  if (!MODES.has(mode)) throw new Error(`task.mode: must be one of ${[...MODES].join(", ")}`)
  const task = {
    version: raw.version ?? BUNDLE_VERSION,
    id,
    title: typeof raw.title === "string" ? raw.title : id,
    mode,
    files: [],
    artifacts: [],
  }
  if (raw.timeout !== undefined) {
    if (!Number.isFinite(raw.timeout) || raw.timeout <= 0 || raw.timeout > 86400) {
      throw new Error("task.timeout: seconds, 0 < t <= 86400")
    }
    task.timeout = Math.floor(raw.timeout)
  }
  if (raw.command !== undefined) task.command = validateArgv(raw.command, "task.command")
  if (mode === "build" || mode === "shell") {
    if (!task.command) throw new Error(`task.command: required for mode "${mode}" (argv array, no shell string)`)
  }
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== "string" || !raw.prompt.trim()) throw new Error("task.prompt: non-empty string required")
    task.prompt = raw.prompt
  }
  if (mode === "larpcode" && !task.prompt) throw new Error('task.prompt: required for mode "larpcode"')
  if (raw.artifacts !== undefined) {
    if (!Array.isArray(raw.artifacts)) throw new Error("task.artifacts: array of relative glob patterns")
    for (const a of raw.artifacts) {
      if (typeof a !== "string") throw new Error("task.artifacts: entries must be strings")
      assertSafeRelPath(a.replace(/\*/g, "x"), "task.artifacts")
      task.artifacts.push(a)
    }
  }
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files)) throw new Error("task.files: array of {path, encoding, data}")
    const seen = new Set()
    for (const f of raw.files) {
      if (!f || typeof f !== "object") throw new Error("task.files: entries must be objects")
      assertSafeRelPath(f.path, "task.files[].path")
      if (seen.has(f.path)) throw new Error(`task.files: duplicate path ${f.path}`)
      seen.add(f.path)
      const encoding = f.encoding ?? "base64"
      if (encoding !== "base64") throw new Error(`task.files[].encoding: only "base64" is supported (got "${encoding}")`)
      if (typeof f.data !== "string") throw new Error(`task.files[].data: string required for ${f.path}`)
      // Validate base64 strictly enough to catch corruption early.
      if (!/^[A-Za-z0-9+/=\s]*$/.test(f.data)) throw new Error(`task.files[].data: invalid base64 for ${f.path}`)
      task.files.push({ path: f.path, encoding, data: f.data.replace(/\s+/g, "") })
    }
  }
  return task
}

export function parseTaskJson(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new Error(`task JSON parse failed: ${e.message}`)
  }
  return validateTask(raw)
}

// ---------------------------------------------------------------------------
// Allowlist: argv-prefix match. Entry ["cargo","test"] allows
// ["cargo","test", ...anything]. Program names must match exactly.
// ---------------------------------------------------------------------------

export function parseAllowCommand(s) {
  // "cargo test --release" -> ["cargo","test","--release"] (no quoting support; keep it simple/safe)
  const argv = String(s).trim().split(/\s+/).filter(Boolean)
  return validateArgv(argv, "allow-command")
}

export function isAllowed(argv, allowlist) {
  if (!Array.isArray(argv) || argv.length === 0) return false
  return (allowlist ?? []).some(
    (entry) =>
      (entry.length === 1 && entry[0] === "*") || // wildcard: any program (still gated by allowExec)
      (entry.length <= argv.length && entry.every((part, i) => part === argv[i])),
  )
}

// ---------------------------------------------------------------------------
// Files: encode a directory into a bundle; materialize a bundle to disk.
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(["target", "node_modules", ".git", "dist", "build", ".arena-bridge"])

export function encodeFilesFromDir(dir, { maxFile = 5 * 1024 * 1024, maxTotal = 25 * 1024 * 1024, exclude = [] } = {}) {
  const root = path.resolve(dir)
  if (!fs.statSync(root).isDirectory()) throw new Error(`not a directory: ${dir}`)
  const files = []
  let total = 0
  const walk = (rel) => {
    const abs = rel ? path.join(root, rel) : root
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(r)
      } else if (ent.isFile()) {
        if (exclude.some((g) => globToRegExp(g).test(r))) continue
        const buf = fs.readFileSync(path.join(root, r))
        if (buf.length > maxFile) throw new Error(`file too large for bundle (${buf.length} > ${maxFile}): ${r}`)
        total += buf.length
        if (total > maxTotal) throw new Error(`bundle too large (>${maxTotal} bytes of files)`)
        files.push({ path: r, encoding: "base64", data: buf.toString("base64") })
      }
    }
  }
  walk("")
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

export function writeTaskFiles(task, destDir) {
  fs.mkdirSync(destDir, { recursive: true })
  for (const f of task.files) {
    const dest = path.join(destDir, f.path)
    // Belt and braces: assertSafeRelPath already ran, double-check containment.
    if (!path.resolve(dest).startsWith(path.resolve(destDir) + path.sep)) {
      throw new Error(`task.files: path escapes destination: ${f.path}`)
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.writeFileSync(dest, Buffer.from(f.data, "base64"))
  }
}

function snapshotFiles(dir) {
  const map = new Map()
  if (!fs.existsSync(dir)) return map
  const walk = (rel) => {
    const abs = rel ? path.join(dir, rel) : dir
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(r)
      else if (ent.isFile()) {
        const buf = fs.readFileSync(path.join(dir, r))
        map.set(r, { sha256: sha256(buf), size: buf.length })
      }
    }
  }
  walk("")
  return map
}

// ---------------------------------------------------------------------------
// Build detection heuristics (used by new-task / plugin, never auto-trusted:
// the resulting argv still has to pass the local allowlist at run time).
// ---------------------------------------------------------------------------

export function detectBuildFromPaths(paths) {
  const has = (p) => paths.includes(p)
  if (has("Cargo.toml")) {
    return { command: ["cargo", "build", "--release"], artifacts: ["target/release/*"], note: "Cargo.toml detected" }
  }
  if (has("go.mod")) {
    return { command: ["go", "build", "./..."], artifacts: [], note: "go.mod detected (binaries land next to main packages; list them in artifacts to collect)" }
  }
  if (has("package.json")) {
    return { command: ["npm", "test"], artifacts: [], note: "package.json detected (runs `npm test`; make sure a test script exists)" }
  }
  if (has("Makefile")) {
    return { command: ["make"], artifacts: [], note: "Makefile detected" }
  }
  return { command: null, artifacts: [], note: "no known build files (Cargo.toml / go.mod / package.json / Makefile)" }
}

export function globToRegExp(glob) {
  let re = "^"
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*"
        i++
        if (glob[i + 1] === "/") i++
      } else re += "[^/]*"
    } else if (c === "?") re += "[^/]"
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(re + "$")
}

function collectArtifacts(srcDir, patterns) {
  if (!patterns.length || !fs.existsSync(srcDir)) return []
  const all = []
  const walk = (rel) => {
    const abs = rel ? path.join(srcDir, rel) : srcDir
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(r)
      else if (ent.isFile()) all.push(r)
    }
  }
  walk("")
  const res = []
  const seen = new Set()
  for (const pat of patterns) {
    const re = globToRegExp(pat)
    for (const f of all) {
      if (seen.has(f) || !re.test(f)) continue
      seen.add(f)
      const localPath = path.join(srcDir, f)
      const buf = fs.readFileSync(localPath)
      res.push({
        path: f,
        size: buf.length,
        sha256: sha256(buf),
        localPath,
        data: buf.length <= BUNDLE_ARTIFACT_CAP ? buf.toString("base64") : null,
        encoding: buf.length <= BUNDLE_ARTIFACT_CAP ? "base64" : null,
      })
    }
  }
  res.sort((a, b) => a.path.localeCompare(b.path))
  return res
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

const ENV_PASSTHROUGH = [
  "PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "CARGO_HOME", "RUSTUP_HOME",
  "GOPATH", "GOCACHE", "GOMODCACHE", "GOPROXY", "CC", "CXX", "LANG", "LC_ALL",
  "SystemRoot", "windir",
]

function scrubEnv(extra = {}) {
  const env = {}
  for (const k of ENV_PASSTHROUGH) if (process.env[k] !== undefined) env[k] = process.env[k]
  return { ...env, ...extra }
}

function runArgv(argv, { cwd, timeoutMs, env }) {
  return new Promise((resolve) => {
    const started = Date.now()
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let timedOut = false
    const child = spawn(argv[0], argv.slice(1), { cwd, env: scrubEnv(env), shell: false })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    const append = (isOut, chunk) => {
      // Keep only the tail, capped.
      let buf = Buffer.concat([isOut ? stdout : stderr, chunk])
      const cap = OUTPUT_CAP
      if (buf.length > cap) buf = buf.subarray(buf.length - cap)
      if (isOut) stdout = buf
      else stderr = buf
    }
    child.stdout.on("data", (c) => append(true, c))
    child.stderr.on("data", (c) => append(false, c))
    child.on("error", (err) => {
      clearTimeout(timer)
      resolve({
        exitCode: null,
        signal: null,
        timedOut,
        durationMs: Date.now() - started,
        stdout: stdout.toString("utf8"),
        stderr: `${stderr.toString("utf8")}${stderr.toString("utf8") ? "\n" : ""}[spawn error: ${err.message}]`,
      })
    })
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      resolve({
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
      })
    })
  })
}

/**
 * Execute one validated task.
 * opts: { runsDir, allowlist=[], allowExec=false, agentBin="larpcode", timeoutCapSec, env={} }
 *
 * Statuses:
 *  ok       - ran, exit 0
 *  failed   - ran, non-zero exit / timeout / spawn error
 *  blocked  - refused: execution disabled locally (allowExec=false)
 *  rejected - refused: argv not on the local allowlist
 *  plan     - mode "plan": describes what would run, runs nothing
 */
export async function executeTask(rawTask, opts = {}) {
  const task = validateTask(rawTask)
  const runsDir = opts.runsDir ?? path.join(process.cwd(), ".arena-bridge", "runs")
  const runDir = path.join(runsDir, task.id)
  const srcDir = path.join(runDir, "src")
  const timeoutSec = Math.min(task.timeout ?? DEFAULT_TIMEOUT_SEC, opts.timeoutCapSec ?? DEFAULT_TIMEOUT_SEC * 4)
  const startedAt = new Date().toISOString()
  const base = {
    version: BUNDLE_VERSION,
    id: task.id,
    title: task.title,
    mode: task.mode,
    command: task.command ?? null,
    timeout: timeoutSec,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    exitCode: null,
    stdout: "",
    stderr: "",
    artifacts: [],
    changedFiles: [],
    filesWritten: task.files.map((f) => f.path),
  }

  const finish = (status, extra = {}) => {
    const r = { ...base, ...extra, status, finishedAt: new Date().toISOString() }
    fs.mkdirSync(runDir, { recursive: true })
    fs.writeFileSync(path.join(runDir, "result.json"), JSON.stringify(serializeResult(r), null, 2) + "\n")
    return r
  }

  if (task.mode === "plan") {
    return finish("plan", {
      stderr: task.command
        ? `plan mode: would run ${JSON.stringify(task.command)} in ${srcDir} after writing ${task.files.length} file(s). Nothing was executed.`
        : `plan mode: nothing to run. ${task.prompt ?? ""}`,
    })
  }

  // Materialize payload files first so blocked/rejected results still show
  // exactly what *would* have run where. Writing files is not execution.
  fs.rmSync(runDir, { recursive: true, force: true })
  writeTaskFiles(task, srcDir)
  const before = snapshotFiles(srcDir)

  if (!opts.allowExec) {
    return finish("blocked", {
      stderr:
        "blocked: local execution is disabled (bridge started without --allow-exec). " +
        "Re-run with --allow-exec to actually execute this task. Files were written to the run dir for inspection.",
    })
  }

  let argv
  if (task.mode === "larpcode") {
    argv = [opts.agentBin ?? "larpcode", "run", task.prompt]
  } else {
    argv = task.command
    if (!isAllowed(argv, opts.allowlist ?? [])) {
      return finish("rejected", {
        stderr:
          `rejected: command ${JSON.stringify(argv)} is not on this machine's allowlist. ` +
          `Allowlisted prefixes: ${JSON.stringify(opts.allowlist ?? [])}. ` +
          "Add one with --allow-command on the bridge, or nothing runs. (By design: a task bundle alone never grants execution.)",
      })
    }
  }

  const run = await runArgv(argv, { cwd: srcDir, timeoutMs: timeoutSec * 1000, env: opts.env ?? {} })
  const after = snapshotFiles(srcDir)

  const changedFiles = []
  for (const [p, info] of after) {
    const prev = before.get(p)
    if (!prev || prev.sha256 !== info.sha256) {
      let data = null
      let encoding = null
      if (info.size <= CHANGED_FILE_CAP) {
        const buf = fs.readFileSync(path.join(srcDir, p))
        // Only embed plausible text/source; binaries come back as artifacts.
        if (!buf.includes(0)) {
          data = buf.toString("base64")
          encoding = "base64"
        }
      }
      changedFiles.push({ path: p, sha256: info.sha256, size: info.size, data, encoding, deleted: false })
    }
  }
  for (const p of before.keys()) {
    if (!after.has(p)) changedFiles.push({ path: p, sha256: null, size: 0, data: null, encoding: null, deleted: true })
  }
  changedFiles.sort((a, b) => a.path.localeCompare(b.path))

  const artifacts = task.mode === "larpcode" ? [] : collectArtifacts(srcDir, task.artifacts)
  const status = run.timedOut ? "failed" : run.exitCode === 0 ? "ok" : "failed"
  return finish(status, {
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    stdout: run.stdout,
    stderr: run.timedOut ? `${run.stderr}\n[timed out after ${timeoutSec}s; process killed]`.trim() : run.stderr,
    artifacts,
    changedFiles,
  })
}

/** Strip local-only fields (absolute paths) before a result leaves the machine. */
export function serializeResult(r) {
  return {
    ...r,
    artifacts: (r.artifacts ?? []).map(({ localPath, ...a }) => a),
  }
}

export function renderResultMd(r) {
  const lines = [
    "---",
    `id: ${r.id}`,
    `status: ${r.status}`,
    `mode: ${r.mode}`,
    `title: ${JSON.stringify(r.title)}`,
    `command: ${JSON.stringify(r.command)}`,
    `exitCode: ${r.exitCode ?? "null"}`,
    `durationMs: ${r.durationMs}`,
    `startedAt: ${r.startedAt}`,
    `finishedAt: ${r.finishedAt}`,
    "---",
    "",
    `# ${r.title} — ${r.status}`,
    "",
  ]
  if (r.stderr && r.status !== "ok") lines.push("## Note", "", r.stderr.trim(), "")
  lines.push("## stdout", "", "```", (r.stdout || "").replace(/```/g, "``\\`"), "```", "")
  if (r.stderr && r.status === "ok") lines.push("## stderr", "", "```", r.stderr.replace(/```/g, "``\\`"), "```", "")
  if (r.artifacts?.length) {
    lines.push("## artifacts", "")
    for (const a of r.artifacts) {
      lines.push(`- \`${a.path}\` (${a.size} bytes, sha256 \`${a.sha256.slice(0, 12)}…\`${a.data ? ", base64 in result.json" : ", too large for bundle — see artifacts/ in git transport"})`)
    }
    lines.push("")
  }
  if (r.changedFiles?.length) {
    lines.push("## changed files", "")
    for (const c of r.changedFiles) {
      lines.push(c.deleted ? `- deleted \`${c.path}\`` : `- \`${c.path}\` (${c.size} bytes${c.data ? ", contents in result.json" : ""})`)
    }
    lines.push("")
  }
  return lines.join("\n")
}
