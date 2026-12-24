// Shared tool implementations for the LarpCode (V2) and classic OpenCode
// (V1) plugin wrappers. Pure Node, no host APIs — the wrappers only adapt
// these functions to each host's tool registration shape.

import fs from "node:fs"
import path from "node:path"
import {
  executeTask,
  parseTaskJson,
  validateTask,
  encodeFilesFromDir,
  detectBuildFromPaths,
  parseAllowCommand,
  BUNDLE_VERSION,
} from "../src/core.mjs"

function config() {
  const allowlist = []
  const raw = process.env.ARENA_BRIDGE_ALLOW_COMMANDS ?? ""
  for (const s of raw.split(";").map((x) => x.trim()).filter(Boolean)) {
    try { allowlist.push(parseAllowCommand(s)) } catch {}
  }
  return {
    allowExec: process.env.ARENA_BRIDGE_ALLOW_EXEC === "1",
    allowlist,
    agentBin: process.env.ARENA_BRIDGE_AGENT_BIN ?? "larpcode",
  }
}

function runsDirFor(workDir) {
  return process.env.ARENA_BRIDGE_RUNS_DIR ?? path.join(workDir, ".arena-bridge", "runs")
}

const tail = (s, n = 4000) => (s && s.length > n ? `…[truncated]\n${s.slice(-n)}` : s ?? "")

export async function arenaStatus(workDir) {
  const runsDir = runsDirFor(workDir)
  const lines = []
  const cfg = config()
  lines.push(`allowExec=${cfg.allowExec} allowlist=${JSON.stringify(cfg.allowlist)} runsDir=${runsDir}`)
  if (fs.existsSync(runsDir)) {
    const ids = fs.readdirSync(runsDir).sort()
    if (!ids.length) lines.push("no runs yet")
    for (const id of ids) {
      const p = path.join(runsDir, id, "result.json")
      if (!fs.existsSync(p)) continue
      try {
        const r = JSON.parse(fs.readFileSync(p, "utf8"))
        lines.push(`${r.status.padEnd(8)} ${r.id}  (${r.mode}${r.command ? " " + r.command.join(" ") : ""}) artifacts=${r.artifacts?.length ?? 0}`)
      } catch {}
    }
  } else {
    lines.push("no runs yet")
  }
  const tasksDir = path.join(workDir, ".arena", "tasks")
  if (fs.existsSync(tasksDir)) {
    const pending = fs.readdirSync(tasksDir).filter((f) => f.endsWith(".json"))
    if (pending.length) lines.push(`task bundles in .arena/tasks: ${pending.join(", ")}`)
  }
  return lines.join("\n")
}

export async function arenaRunTask(taskJson, workDir) {
  const task = parseTaskJson(taskJson)
  const cfg = config()
  const result = await executeTask(task, {
    runsDir: runsDirFor(workDir),
    allowlist: cfg.allowlist,
    allowExec: cfg.allowExec,
    agentBin: cfg.agentBin,
  })
  const lines = [
    `task ${result.id}: ${result.status} (exit ${result.exitCode ?? "—"}, ${result.durationMs}ms)`,
    `run dir: ${path.join(runsDirFor(workDir), result.id)}`,
  ]
  if (result.artifacts.length) {
    lines.push("artifacts:")
    for (const a of result.artifacts) lines.push(`  - ${a.localPath} (${a.size} bytes, sha256 ${a.sha256.slice(0, 12)}…)`)
  }
  if (result.changedFiles.length) {
    lines.push("changed files: " + result.changedFiles.map((c) => (c.deleted ? `-${c.path}` : c.path)).join(", "))
  }
  if (result.stderr) lines.push("--- stderr ---\n" + tail(result.stderr))
  if (result.stdout) lines.push("--- stdout ---\n" + tail(result.stdout))
  if (result.status === "blocked") lines.push("hint: start the host with ARENA_BRIDGE_ALLOW_EXEC=1 to execute.")
  if (result.status === "rejected") lines.push(`hint: add the command to ARENA_BRIDGE_ALLOW_COMMANDS (semicolon-separated prefixes).`)
  return lines.join("\n")
}

export async function arenaNewTask(input, workDir) {
  const fromDir = path.resolve(workDir, input.from_dir)
  const files = encodeFilesFromDir(fromDir)
  const task = {
    version: BUNDLE_VERSION,
    id: input.id,
    title: input.title ?? input.id,
    mode: input.mode ?? "build",
    files,
  }
  let note = ""
  if (input.command) {
    task.command = input.command.trim().split(/\s+/).filter(Boolean)
  } else if (input.detect) {
    const d = detectBuildFromPaths(files.map((f) => f.path))
    note = d.note
    if (d.command) task.command = d.command
    if (d.artifacts.length) task.artifacts = d.artifacts
  }
  if (input.artifacts?.length) task.artifacts = input.artifacts
  if (input.prompt) task.prompt = input.prompt
  const validated = validateTask(task)
  const tasksDir = process.env.ARENA_BRIDGE_TASKS_DIR ?? path.join(workDir, ".arena", "tasks")
  fs.mkdirSync(tasksDir, { recursive: true })
  const out = path.join(tasksDir, `${validated.id}.json`)
  fs.writeFileSync(out, JSON.stringify(validated, null, 2) + "\n")
  return [
    `wrote ${out} (${validated.files.length} file(s))`,
    note ? `detect: ${note}` : "",
    validated.command ? `command: ${JSON.stringify(validated.command)}` : "",
    "commit this file to the tasks branch, POST it to the relay, or drop it into the bridge UI.",
  ].filter(Boolean).join("\n")
}

export async function arenaChat(input) {
  let mod
  try {
    mod = await import("../src/arena-web.mjs")
  } catch (e) {
    return `arena_chat unavailable: could not load arena-web client (${e.message})`
  }
  const client = mod.createClient()
  if (!client.authSource()) {
    return [
      "arena_chat is not configured on this machine (no Arena session).",
      "Set ARENA_EMAIL + ARENA_PASSWORD, or ARENA_COOKIE (raw Cookie header incl. both arena-auth-prod-v1.0 and .1 chunks),",
      `or write ${mod.credentialsPath()} — see README "Token mode". NEVER paste credentials into this chat.`,
    ].join("\n")
  }
  try {
    const out = await client.chat({
      messages: [
        ...(input.system ? [{ role: "system", content: input.system }] : []),
        { role: "user", content: input.prompt },
      ],
      model: input.model || process.env.ARENA_MODEL || undefined,
    })
    return `[arena-web via ${out.model}]${out.reasoning ? `\n(reasoning omitted: ${out.reasoning.length} chars)` : ""}\n\n${out.text}`
  } catch (e) {
    return `arena_chat failed: ${e.message}\nRun \`node src/arena-web.mjs check\` for diagnostics (it prints no secrets).`
  }
}

export const TOOL_DEFS = [
  {
    name: "arena_status",
    description:
      "Show arena-bridge configuration (allowExec, allowlist) and results of previous task runs on this machine (compile/test tasks sent by an Arena-side agent).",
    input: { type: "object", properties: {}, additionalProperties: false },
    run: (_input, workDir) => arenaStatus(workDir),
  },
  {
    name: "arena_run_task",
    description:
      "Execute an arena task bundle (JSON string) on this machine: materializes its embedded files into a clean run dir, runs its argv command (e.g. cargo build / go test) if allowlisted, returns logs, changed files, and artifact paths. This is how an Arena-side agent enlists this machine to compile or test code it cannot run itself.",
    input: {
      type: "object",
      properties: { task_json: { type: "string", description: "The complete task bundle JSON" } },
      required: ["task_json"],
      additionalProperties: false,
    },
    run: (input, workDir) => arenaRunTask(input.task_json, workDir),
  },
  {
    name: "arena_new_task",
    description:
      "Package a local source directory into a task bundle (.arena/tasks/<id>.json) so it can be sent to another machine / the Arena side via git, HTTPS relay, or the bridge web UI. Optionally auto-detects the build command (Cargo.toml -> cargo build --release, go.mod -> go build ./..., package.json -> npm test).",
    input: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        from_dir: { type: "string", description: "Source directory to bundle (relative to the worktree)" },
        command: { type: "string", description: 'Optional argv as one string, e.g. "cargo test"' },
        mode: { type: "string", enum: ["build", "shell", "larpcode", "plan"] },
        detect: { type: "boolean" },
        artifacts: { type: "array", items: { type: "string" }, description: "Glob patterns for output files to collect" },
        prompt: { type: "string", description: 'For mode "larpcode": prompt handed to `larpcode run`' },
      },
      required: ["id", "from_dir"],
      additionalProperties: false,
    },
    run: (input, workDir) => arenaNewTask(input, workDir),
  },
]
