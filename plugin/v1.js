// Classic OpenCode V1 plugin entrypoint (`@opencode-ai/plugin`).
// For upstream OpenCode v1 hosts that still load the promise-style API.
// LarpCode (current builds) uses the V2 API — use plugin/v2.js there.
//
// Install: copy/symlink this repo into .opencode/plugins/ (project) or
// ~/.config/opencode/plugins/ (global), or reference plugin/v1.js from
// opencode.json "plugin": ["file:///absolute/path/.../plugin/v1.js"].
//
// Execution gating env (same as the standalone bridge):
//   ARENA_BRIDGE_ALLOW_EXEC=1
//   ARENA_BRIDGE_ALLOW_COMMANDS="cargo test;go build;cargo build"

import { tool } from "@opencode-ai/plugin"
import { TOOL_DEFS } from "./shared.mjs"

function zodArgs(def) {
  // Translate our JSON-schemaLite input into tool.schema calls.
  const args = {}
  for (const [k, spec] of Object.entries(def.input.properties ?? {})) {
    let s =
      spec.type === "number" ? tool.schema.number()
      : spec.type === "boolean" ? tool.schema.boolean()
      : spec.type === "array" ? tool.schema.array(tool.schema.string())
      : tool.schema.string()
    if (spec.description) s = s.describe(spec.description)
    if (!def.input.required?.includes(k)) s = s.optional()
    args[k] = s
  }
  return args
}

export const ArenaExt = async (ctx, options) => {
  setPluginOptions(options ?? ctx?.options ?? {})
  const hooks = { tool: {} }
  for (const def of TOOL_DEFS) {
    hooks.tool[def.name] = tool({
      description: def.description,
      args: zodArgs(def),
      async execute(args, context) {
        const workDir = context?.worktree ?? context?.directory ?? ctx?.worktree ?? ctx?.directory ?? process.cwd()
        return await def.run(args ?? {}, workDir)
      },
    })
  }
  return hooks
}

export default ArenaExt
