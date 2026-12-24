// Dogfood loader: opening this repo as a project in LarpCode (V2) or classic
// OpenCode (V1) auto-loads the arena extension from ../../plugin/.
// LarpCode resolves a local plugin directory's server entrypoint as
// `<dir>/server` or `<dir>/index`; classic OpenCode loads plugin files/dirs
// from .opencode/plugins/. This shim picks whichever host is present.
//
// For use in *other* projects, copy this whole repo into your config plugin
// dir instead (see README "Install the plugin") — relative imports below
// assume the repo layout is preserved.

let mod
try {
  mod = await import("../../../plugin/v2.js")
} catch {
  try {
    mod = await import("../../../plugin/v1.js")
  } catch (e) {
    console.error("[arena-ext] neither @opencode/plugin (V2) nor @opencode-ai/plugin (V1) could be loaded:", e?.message)
    mod = { default: async () => ({}) }
  }
}

export default mod.default ?? mod.ArenaExt
