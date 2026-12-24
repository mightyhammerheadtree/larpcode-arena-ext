#!/usr/bin/env node
// arena-new-task: build a task bundle from a directory of source files.
//
//   node src/new-task.mjs --id build-hello --from-dir ./hello-rs --detect --out .arena/tasks/build-hello.json
//   node src/new-task.mjs --id run-tests --from-dir ./proj --command "cargo test" --timeout 300
//
// The bundle is plain JSON. Commit it to the `arena/tasks` branch (git
// transport), POST it to your relay (poll transport), or hand the file to
// the user to drop into the bridge web UI.

import fs from "node:fs"
import path from "node:path"
import {
  validateTask,
  encodeFilesFromDir,
  detectBuildFromPaths,
  parseAllowCommand,
  BUNDLE_VERSION,
} from "./core.mjs"

function parseArgs(argv) {
  const o = { files: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`)
      return argv[++i]
    }
    switch (a) {
      case "--id": o.id = next(); break
      case "--title": o.title = next(); break
      case "--mode": o.mode = next(); break
      case "--from-dir": o.fromDir = next(); break
      case "--file": o.files.push(next()); break // extra single file, path preserved relative to cwd-parent… see below
      case "--command": o.command = parseAllowCommand(next()); break
      case "--command-json": o.command = JSON.parse(next()); break
      case "--artifact": (o.artifacts ??= []).push(next()); break
      case "--timeout": o.timeout = Number(next()); break
      case "--prompt": o.prompt = next(); break
      case "--prompt-file": o.prompt = fs.readFileSync(next(), "utf8"); break
      case "--detect": o.detect = true; break
      case "--out": o.out = next(); break
      case "--stdin-files": o.stdinFiles = true; break
      case "--help": case "-h": o.help = true; break
      default: throw new Error(`unknown argument: ${a}`)
    }
  }
  return o
}

export function buildTask(opts) {
  if (!opts.id) throw new Error("--id is required")
  const task = {
    version: BUNDLE_VERSION,
    id: opts.id,
    title: opts.title ?? opts.id,
    mode: opts.mode ?? "build",
    files: [],
  }
  if (opts.timeout !== undefined) task.timeout = opts.timeout
  if (opts.prompt !== undefined) task.prompt = opts.prompt

  if (opts.fromDir) {
    task.files = encodeFilesFromDir(opts.fromDir)
  }
  for (const rel of opts.files ?? []) {
    const abs = path.resolve(rel)
    if (!fs.statSync(abs).isFile()) throw new Error(`--file: not a file: ${rel}`)
    task.files.push({
      path: rel.split(path.sep).join("/"),
      encoding: "base64",
      data: fs.readFileSync(abs).toString("base64"),
    })
  }

  let note = null
  if (opts.detect) {
    const d = detectBuildFromPaths(task.files.map((f) => f.path))
    note = d.note
    if (!opts.command && d.command) task.command = d.command
    if (!opts.artifacts?.length && d.artifacts.length) task.artifacts = d.artifacts
  }
  if (opts.command) task.command = opts.command
  if (opts.artifacts?.length) task.artifacts = opts.artifacts
  if (task.mode === "larpcode" && !task.prompt) {
    throw new Error('--mode larpcode needs --prompt "..." or --prompt-file <file>')
  }
  const validated = validateTask(task)
  return { task: validated, note }
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
    if (opts.help || !opts.id) {
      console.log(`arena-new-task — package a directory into a task bundle

  node src/new-task.mjs --id <id> --from-dir <dir> [--detect] [--command "<argv>"] [--artifact "<glob>"] [--out <.arena/tasks/<id>.json>]

  --detect         infer command/artifacts from Cargo.toml / go.mod / package.json / Makefile
  --command        argv string, e.g. "cargo test" (split on whitespace, no shell)
  --command-json   argv as JSON array
  --artifact       output glob to collect afterwards (repeatable)
  --mode           build | shell | larpcode | plan (default build)
  --prompt         prompt text (mode larpcode)  --prompt-file <file>
  --timeout        per-task timeout seconds
  --file           add one extra file (repeatable)`)
      return
    }
    const { task, note } = buildTask(opts)
    const json = JSON.stringify(task, null, 2) + "\n"
    const out = opts.out ?? `.arena/tasks/${task.id}.json`
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
    fs.writeFileSync(out, json)
    console.log(`wrote ${out}  (${task.files.length} file(s), ${json.length} bytes)`)
    if (note) console.log(`detect: ${note}`)
    if (task.command) console.log(`command: ${JSON.stringify(task.command)}`)
    if (task.artifacts?.length) console.log(`artifacts: ${JSON.stringify(task.artifacts)}`)
    console.log("next: commit this file to your tasks branch (git), POST it to your relay, or drop it into the bridge UI.")
  } catch (e) {
    console.error("arena-new-task:", e.message)
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main()
