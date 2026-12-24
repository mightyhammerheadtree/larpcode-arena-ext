// Git transport for arena-bridge bundles, shared by the standalone CLI
// (src/bridge.mjs) and the LarpCode/OpenCode plugin (plugin/shared.mjs).
//
// Tasks are read from `.arena/tasks/*.json` on the tasks branch via git
// plumbing (no checkout juggling); results are pushed to the results
// branch as a tree built in a temporary index. The user's own checkout
// is never touched — this module keeps its own clone under workDir.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { executeTask, serializeResult, renderResultMd, parseTaskJson, sha256 } from "./core.mjs"

export function git(args, { cwd, input, env } = {}) {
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

/** One clone per repo (keyed by remote) so a single workDir can serve many projects. */
export function cloneDirFor(workDir, repo) {
  return path.join(workDir, `clone-${sha256(Buffer.from(String(repo))).slice(0, 12)}`)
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

function normalize(opts) {
  return {
    tasksBranch: opts.tasksBranch ?? "arena/tasks",
    resultsBranch: opts.resultsBranch ?? "arena/results",
    reportBlocked: opts.reportBlocked ?? false,
    log: opts.log ?? ((m) => console.log("[arena-bridge]", m)),
    ...opts,
  }
}

/**
 * One git pass: fetch tasks branch, execute pending tasks, push results.
 * opts: { repo (url|path), workDir, runsDir, allowlist, allowExec,
 *         agentBin, timeoutCapSec, tasksBranch, resultsBranch,
 *         reportBlocked, log(msg) }
 * Returns { ran, results: [{id, status}] }.
 */
export async function gitPass(rawOpts) {
  const opts = normalize(rawOpts)
  const { log } = opts
  const repoDir = ensureClone(cloneDirFor(opts.workDir, opts.repo), opts.repo)
  const tasksRef = `origin/${opts.tasksBranch}`
  const resultsRef = `origin/${opts.resultsBranch}`
  if (!gitOk(["rev-parse", "--verify", "--quiet", tasksRef], { cwd: repoDir })) {
    log(`no tasks branch yet (${opts.tasksBranch}); nothing to do`)
    return { ran: 0, results: [] }
  }
  const doneIds = new Set(
    listTree(repoDir, resultsRef, ".arena/results")
      .map((p) => p.split("/")[2])
      .filter(Boolean),
  )
  const taskPaths = listTree(repoDir, tasksRef, ".arena/tasks").filter((p) => p.endsWith(".json"))
  let ran = 0
  const results = []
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
    const result = await executeTask(task, {
      runsDir: opts.runsDir,
      allowlist: opts.allowlist ?? [],
      allowExec: opts.allowExec ?? false,
      agentBin: opts.agentBin,
      timeoutCapSec: opts.timeoutCapSec,
    })
    log(`  -> ${result.status}${result.artifacts.length ? `, ${result.artifacts.length} artifact(s)` : ""}`)
    results.push({ id: task.id, status: result.status })
    if ((result.status === "blocked" || result.status === "rejected") && !opts.reportBlocked) {
      // Default: do NOT mark the task done. The user can fix flags/allowlist
      // and the same task runs again. Opt in with reportBlocked to write
      // blocked/rejected results back (visible to the Arena side either way
      // via `status` output locally).
      log("  (not reported back; enable allowExec / fix allowlist, or pass reportBlocked)")
      continue
    }
    pushResult(repoDir, opts, result)
    ran++
  }
  return { ran, results }
}

function pushResult(repoDir, opts, result) {
  const { log } = opts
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

/** List tasks on the tasks branch with done/pending state. */
export async function gitStatusList(rawOpts) {
  const opts = normalize(rawOpts)
  const repoDir = ensureClone(cloneDirFor(opts.workDir, opts.repo), opts.repo)
  const tasksRef = `origin/${opts.tasksBranch}`
  const resultsRef = `origin/${opts.resultsBranch}`
  const done = new Set(listTree(repoDir, resultsRef, ".arena/results").map((p) => p.split("/")[2]).filter(Boolean))
  const tasks = listTree(repoDir, tasksRef, ".arena/tasks").filter((p) => p.endsWith(".json"))
  const rows = []
  for (const tp of tasks) {
    let id = path.basename(tp, ".json")
    try { id = parseTaskJson(showFile(repoDir, tasksRef, tp).toString("utf8")).id } catch {}
    rows.push({ id, path: tp, done: done.has(id) })
  }
  return rows
}
