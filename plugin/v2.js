// LarpCode / OpenCode V2 plugin entrypoint (`@opencode/plugin`, Plugin.define).
// Verified against LarpCode's packages/plugin Promise API:
//   ctx.tool.transform((tools) => tools.add({ name, options, description,
//     input: Schema.Struct({...}), output: Schema.Struct({...}),
//     execute: async (input, context) => ({ output, content }) }))
//   ctx.skill.transform / Skill.Info.make — same pattern as LarpCode's bundled figma plugin.
//
// Install: see README "Install the plugin". In short: clone this repo into
//   <config>/opencode/plugins/larpcode-arena-ext   (global)
// or point a project's plugin config at <clone>/plugin/v2.js, then restart LarpCode.
//
// Tools registered for the model:
//   arena_status   — bridge config + previous run results on this machine
//   arena_run_task — execute an Arena-side task bundle here (compile/test enlistment)
//   arena_new_task — package a local directory into a task bundle to send back out
//
// Execution gating (env, read per call): ARENA_BRIDGE_ALLOW_EXEC=1 and
// ARENA_BRIDGE_ALLOW_COMMANDS="cargo test;go build;cargo build" (argv prefixes).

import { Plugin, Skill } from "@opencode/plugin"
import { Schema } from "effect"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { TOOL_DEFS } from "./shared.mjs"

function schemaFor(def) {
  const fields = {}
  for (const [k, spec] of Object.entries(def.input.properties ?? {})) {
    let f =
      spec.type === "number" ? Schema.Number
      : spec.type === "boolean" ? Schema.Boolean
      : spec.type === "array" ? Schema.Array(Schema.String)
      : Schema.String
    if (!def.input.required?.includes(k)) f = Schema.optional(f)
    fields[k] = f
  }
  return Schema.Struct(fields)
}

async function loadSkill() {
  try {
    const path = fileURLToPath(new URL("./SKILL.md", import.meta.url))
    const raw = await readFile(path, "utf8")
    const body = raw.startsWith("---") ? raw.slice(raw.indexOf("\n---", 3) + 4).trim() : raw.trim()
    return Skill.Info.make({
      id: Skill.ID.make("arena-bridge"),
      name: Skill.Name.make("arena-bridge"),
      description:
        "Use the arena_* tools to enlist this machine for an Arena-side agent: run task bundles (embedded source + build/test commands like cargo build or go test) locally and return logs, changed files, and compiled artifacts. Also use them to package local code into bundles to send back.",
      autoinvoke: true,
      path,
      content: body,
    })
  } catch {
    return null
  }
}

export default Plugin.define({
  id: "larpcode.arena-ext",
  async setup(ctx, maybeOptions) {
    setPluginOptions({ ...(ctx?.options ?? {}), ...(maybeOptions ?? {}) })
    const setupDir = ctx?.location?.directory ?? process.cwd()

    await ctx.tool.transform((tools) => {
      for (const def of TOOL_DEFS) {
        try {
          if (tools.get(def.name)) continue
        } catch {}
        tools.add({
          name: def.name,
          options: { codemode: false },
          description: def.description,
          input: schemaFor(def),
          output: Schema.Struct({ text: Schema.String }),
          async execute(input, context) {
            const workDir = context?.worktree ?? context?.directory ?? setupDir
            const text = await def.run(input ?? {}, workDir)
            return { output: { text }, content: text }
          },
        })
      }
    })

    const skill = await loadSkill()
    if (skill) {
      await ctx.skill.transform((editor) => {
        if (!editor.get(skill.id)) editor.add(skill)
      })
    }
  },
})
