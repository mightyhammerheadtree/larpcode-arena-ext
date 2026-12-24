// Shared tool implementations for the LarpCode (V2) and classic OpenCode
// (V1) plugin wrappers. Pure Node, no host APIs — the wrappers only adapt
// these functions to each host's tool registration shape.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  executeTask,
  parseTaskJson,
  validateTask,
  encodeFilesFromDir,
  detectBuildFromPaths,
  parseAllowCommand,
  BUNDLE_VERSION,
} from "../src/core.mjs"

// Plugin options from the config entry, e.g.
//   { "package": "github:mightyhammerheadtree/larpcode-arena-ext#main",
//     "options": { "allowExec": true, "allowCommands": ["cargo test", "go build"], "repo": "https://…" } }
// Wrappers call setPluginOptions(ctx.options) at setup. Env vars remain as
// fallback (options win when present). This is what makes the plugin usable
// from the LarpCode desktop app without setting OS environment variables.
export const PLUGIN_VERSION = "0.2.0"

let pluginOptions = {}
let pluginOptionsSource = "none"

// Fallback: some hosts (notably the desktop GUI loader) may not pass config
// options through, so also read this plugin's own entry straight from the
// global opencode.json. Host-passed options still win when present.
function stripJsonc(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1")
}

export function configFileCandidates() {
  const list = []
  if (process.env.OPENCODE_CONFIG) list.push(process.env.OPENCODE_CONFIG)
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config")
  list.push(path.join(xdg, "opencode", "opencode.json"), path.join(xdg, "opencode", "opencode.jsonc"))
  if (process.env.APPDATA) {
    for (const id of ["ai.larpcode.desktop", "ai.larpcode.desktop.dev"]) {
      list.push(
        path.join(process.env.APPDATA, id, "xdg", "config", "opencode", "opencode.json"),
        path.join(process.env.APPDATA, id, "xdg", "config", "opencode", "opencode.jsonc"),
      )
    }
  }
  return list
}

export function optionsFromConfigFile() {
  for (const file of configFileCandidates()) {
    try {
      const data = JSON.parse(stripJsonc(fs.readFileSync(file, "utf8")))
      const entries = [...(data.plugins ?? []), ...(data.plugin ?? [])]
      for (const e of entries) {
        if (e && typeof e === "object" && typeof e.package === "string" && e.package.includes("larpcode-arena-ext") && e.options && typeof e.options === "object") {
          return { options: e.options, file }
        }
      }
    } catch {}
  }
  return { options: {}, file: null }
}

export function setPluginOptions(o = {}) {
  const passed = o && typeof o === "object" ? o : {}
  const fromFile = optionsFromConfigFile()
  pluginOptions = { ...fromFile.options, ...passed }
  pluginOptionsSource = Object.keys(passed).length ? "host options" : fromFile.file ? `config file (${fromFile.file})` : "none"
}

function config() {
  const allowlist = []
  const optCmds = pluginOptions.allowCommands ?? pluginOptions.allowCommand
  if (Array.isArray(optCmds) && optCmds.length) {
    for (const c of optCmds) {
      try { allowlist.push(Array.isArray(c) ? c : parseAllowCommand(String(c))) } catch {}
    }
  } else {
    const raw = process.env.ARENA_BRIDGE_ALLOW_COMMANDS ?? ""
    for (const s of raw.split(";").map((x) => x.trim()).filter(Boolean)) {
      try { allowlist.push(parseAllowCommand(s)) } catch {}
    }
  }
  return {
    allowExec: pluginOptions.allowExec ?? process.env.ARENA_BRIDGE_ALLOW_EXEC === "1",
    allowExecSource:
      pluginOptions.allowExec !== undefined
        ? `plugin options (${pluginOptionsSource})`
        : process.env.ARENA_BRIDGE_ALLOW_EXEC !== undefined
          ? "env ARENA_BRIDGE_ALLOW_EXEC"
          : "default (off)",
    optionsSource: pluginOptionsSource,
    allowlist: pluginOptions.allowAny ? [...allowlist, ["*"]] : allowlist,
    agentBin: pluginOptions.agentBin ?? process.env.ARENA_BRIDGE_AGENT_BIN ?? "larpcode",
    repo: pluginOptions.repo ?? process.env.ARENA_BRIDGE_REPO ?? null,
    workDir: pluginOptions.workDir ?? null,
    tasksBranch: pluginOptions.tasksBranch ?? null,
    resultsBranch: pluginOptions.resultsBranch ?? null,
    reportBlocked: pluginOptions.reportBlocked ?? process.env.ARENA_BRIDGE_REPORT_BLOCKED === "1",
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
  lines.push(`pluginVersion=${PLUGIN_VERSION} pluginPath=${fileURLToPath(new URL(".", import.meta.url))}`)
  lines.push(`allowExec=${cfg.allowExec} (${cfg.allowExecSource}) allowlist=${JSON.stringify(cfg.allowlist)} runsDir=${runsDir}`)
  lines.push(`repo=${cfg.repo ?? "(not set)"} optionsSource=${cfg.optionsSource}`)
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

export async function arenaBridgeOnce(input, workDir) {
  const cfg = config()
  const repo = input?.repo || cfg.repo
  if (!repo) {
    return [
      "arena_bridge_once needs a git repo URL/path (tasks branch `.arena/tasks/*.json` → results branch).",
      'Pass it as the `repo` argument, e.g. repo="https://github.com/you/repo.git",',
      'or set options.repo in opencode.json / env ARENA_BRIDGE_REPO.',
    ].join("\n")
  }
  const bridgeWork = cfg.workDir ? path.resolve(workDir, cfg.workDir) : path.join(workDir, ".arena-bridge")
  const lines = []
  let gitPass
  try {
    ;({ gitPass } = await import("../src/git-transport.mjs"))
  } catch (e) {
    return `arena_bridge_once unavailable: could not load git transport (${e.message}). Is git installed and on PATH?`
  }
  try {
    const res = await gitPass({
      repo,
      workDir: bridgeWork,
      runsDir: runsDirFor(workDir),
      allowlist: cfg.allowlist,
      allowExec: cfg.allowExec,
      agentBin: cfg.agentBin,
      tasksBranch: input?.tasks_branch || cfg.tasksBranch || "arena/tasks",
      resultsBranch: input?.results_branch || cfg.resultsBranch || "arena/results",
      reportBlocked: cfg.reportBlocked,
      log: (m) => lines.push(String(m)),
    })
    lines.push(`arena_bridge_once: ${res.ran} result(s) pushed${res.results.length ? `; attempted: ${res.results.map((r) => `${r.id}=${r.status}`).join(", ")}` : "; no pending tasks"}`)
  } catch (e) {
    lines.push(`arena_bridge_once failed: ${e.message}`)
  }
  lines.push("--- arena_status ---")
  lines.push(await arenaStatus(workDir))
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
  if (result.status === "blocked") lines.push('hint: set plugin option "allowExec": true in opencode.json, or env ARENA_BRIDGE_ALLOW_EXEC=1, then restart the host.')
  if (result.status === "rejected") lines.push(`hint: add the command to plugin option allowCommands or env ARENA_BRIDGE_ALLOW_COMMANDS (argv prefixes).`)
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

export const TOOL_DEFS = [
  {
    name: "arena_bridge_once",
    description:
      "Fetch pending task bundles from a git repo's tasks branch (default arena/tasks, .arena/tasks/*.json), execute them on this machine (compile/test enlistment from an Arena-side agent), and push results + artifacts back to the results branch. This is the one-call 'pick up work from Arena' command — no separate CLI needed. Repo comes from the argument, plugin options.repo, or env ARENA_BRIDGE_REPO. Execution still gated by allowExec + allowlist (see arena_status).",
    input: {
      type: "object",
      properties: {
        repo: { type: "string", description: "Git remote URL or local path of the repo carrying .arena/tasks/*.json" },
        tasks_branch: { type: "string" },
        results_branch: { type: "string" },
      },
      required: [],
      additionalProperties: false,
    },
    run: (input, workDir) => arenaBridgeOnce(input, workDir),
  },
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
      "Package a local source directory into a task bundle (.arena/tasks/<id>.json) so it can be sent to the Arena side via git, or run here with arena_run_task. Optionally auto-detects the build command (Cargo.toml -> cargo build --release, go.mod -> go build ./..., package.json -> npm test).",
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
