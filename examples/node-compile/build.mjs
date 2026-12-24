import fs from "node:fs"
import path from "node:path"

const entry = path.join("src", "hello.mjs")
const source = fs.readFileSync(entry, "utf8")

fs.mkdirSync("dist", { recursive: true })
fs.writeFileSync(path.join("dist", "hello.mjs"), source)
fs.writeFileSync(path.join("dist", "out.txt"), "compiled-by-local-machine\n")
console.log("build ok: dist/hello.mjs")
