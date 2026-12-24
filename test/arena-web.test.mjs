import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createClient, chunkCombinedToken, parseCookieHeader } from "../src/arena-web.mjs"
import { arenaChat } from "../plugin/shared.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "arena-web-test-"))

const ENV_KEYS = ["ARENA_COOKIE", "ARENA_AUTH_V10", "ARENA_AUTH_V11", "ARENA_AUTH_TOKEN", "ARENA_EMAIL", "ARENA_PASSWORD", "ARENA_CREDENTIALS_FILE", "ARENA_MODEL", "ARENA_WEB_BASE_URL"]
function cleanEnv() {
  const saved = {}
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k] }
  return () => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } }
}

function startMockArena() {
  const state = { signIns: 0, lastChat: null, requireChunks: false, signInBody: null }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      if (req.method === "POST" && url.pathname === "/nextjs-api/sign-in/email") {
        state.signIns++
        state.signInBody = JSON.parse(body)
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": [
            "arena-auth-prod-v1.0=AAAchunk; Path=/; HttpOnly",
            "arena-auth-prod-v1.1=BBBchunk; Path=/; HttpOnly",
            "__cf_bm=cfval; Path=/",
          ],
        })
        res.end(JSON.stringify({ success: true, user: { id: "u1" } }))
      } else if (req.method === "GET" && url.pathname === "/nextjs-api/model-catalog") {
        if (state.requireChunks && !(req.headers.cookie ?? "").includes("arena-auth-prod-v1.1=")) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ message: "User not found" }))
          return
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([
          {
            arena: "chat", complete: true,
            models: [
              { id: "uuid-a", publicName: "model-a", organization: "acme", capabilities: { outputCapabilities: { text: true } } },
              { id: "uuid-b", publicName: "model-b", organization: "acme", capabilities: { outputCapabilities: { text: true } } },
            ],
          },
          {
            arena: "image", complete: true,
            models: [{ id: "uuid-c", publicName: "pic-model", capabilities: { outputCapabilities: { image: true } } }],
          },
        ]))
      } else if (req.method === "POST" && url.pathname === "/nextjs-api/stream/create-evaluation") {
        state.lastChat = { cookie: req.headers.cookie ?? "", body: JSON.parse(body) }
        if (state.requireChunks && !(req.headers.cookie ?? "").includes("arena-auth-prod-v1.1=")) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ message: "User not found" }))
          return
        }
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.end(['ag:"thinking "', 'a0:"Hello "', 'a0:"world"', 'ad:{"finishReason":"stop"}', ""].join("\n"))
      } else {
        res.writeHead(404).end("{}")
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, state, baseUrl: `http://127.0.0.1:${server.address().port}` }))
  })
}

test("arena-web: email sign-in captures chunked cookies, persists 0600, chat streams text+reasoning", async () => {
  const restore = cleanEnv()
  const { server, state, baseUrl } = await startMockArena()
  try {
    const credFile = path.join(tmp(), "credentials.json")
    const client = createClient({ baseUrl, email: "me@example.com", password: "hunter2", credentials: {}, credentialsFile: credFile })
    const out = await client.chat({ messages: [{ role: "user", content: "hi" }], model: "model-a" })
    assert.equal(out.text, "Hello world")
    assert.equal(out.reasoning, "thinking ")
    assert.equal(out.model, "model-a")
    assert.equal(state.signIns, 1)
    assert.deepEqual(
      { email: state.signInBody.email, shouldLinkHistory: state.signInBody.shouldLinkHistory },
      { email: "me@example.com", shouldLinkHistory: true },
    )
    // Both chunks + cf cookie were sent on the chat request
    assert.match(state.lastChat.cookie, /arena-auth-prod-v1\.0=AAAchunk/)
    assert.match(state.lastChat.cookie, /arena-auth-prod-v1\.1=BBBchunk/)
    assert.match(state.lastChat.cookie, /__cf_bm=cfval/)
    // Payload matches the real create-evaluation shape
    assert.equal(state.lastChat.body.modelAId, "uuid-a")
    assert.equal(state.lastChat.body.mode, "direct-battle")
    assert.equal(state.lastChat.body.modality, "chat")
    assert.equal(state.lastChat.body.userMessage.content, "hi")
    // Persisted credentials file is owner-only
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(credFile).mode & 0o777, 0o600)
    }
    const saved = JSON.parse(fs.readFileSync(credFile, "utf8"))
    assert.equal(saved.email, "me@example.com")
    assert.match(saved.cookie, /arena-auth-prod-v1\.1=BBBchunk/)
  } finally {
    server.close()
    restore()
  }
})

test("arena-web: combined token is re-chunked .0/.1 and round-trips", async () => {
  const restore = cleanEnv()
  const { server, state, baseUrl } = await startMockArena()
  try {
    const token = "A".repeat(5000) + "TAIL"
    process.env.ARENA_AUTH_TOKEN = token
    const client = createClient({ baseUrl, credentials: {}, credentialsFile: path.join(tmp(), "c.json") })
    const out = await client.chat({ messages: [{ role: "user", content: "hi" }], model: "model-b" })
    assert.equal(out.text, "Hello world")
    const sent = parseCookieHeader(state.lastChat.cookie)
    assert.equal((sent.get("arena-auth-prod-v1.0") ?? "") + (sent.get("arena-auth-prod-v1.1") ?? ""), token)
    // unit-level: short token stays single-cookie
    assert.equal(chunkCombinedToken("short").get("arena-auth-prod-v1"), "short")
  } finally {
    server.close()
    restore()
  }
})

test("arena-web: 401 with truncated cookie triggers re-sign-in and retry", async () => {
  const restore = cleanEnv()
  const { server, state, baseUrl } = await startMockArena()
  state.requireChunks = true
  try {
    const client = createClient({
      baseUrl,
      email: "me@example.com",
      password: "hunter2",
      credentials: {},
      credentialsFile: path.join(tmp(), "c.json"),
      cookieHeader: "arena-auth-prod-v1.0=ONLYCHUNK0", // truncated session -> 401
    })
    const out = await client.chat({ messages: [{ role: "user", content: "hi" }], model: "model-a" })
    assert.equal(out.text, "Hello world")
    assert.ok(state.signIns >= 1, "should have re-signed-in after 401")
    assert.match(state.lastChat.cookie, /arena-auth-prod-v1\.1=BBBchunk/)
  } finally {
    server.close()
    restore()
  }
})

test("arena-web: unknown model error lists available public names", async () => {
  const restore = cleanEnv()
  const { server, baseUrl } = await startMockArena()
  try {
    const client = createClient({
      baseUrl, credentials: {}, credentialsFile: path.join(tmp(), "c.json"),
      cookieHeader: "arena-auth-prod-v1.0=AAA; arena-auth-prod-v1.1=BBB",
    })
    await assert.rejects(
      client.chat({ messages: [{ role: "user", content: "hi" }], model: "nope-model" }),
      /model-a.*model-b/s,
    )
  } finally {
    server.close()
    restore()
  }
})

test("plugin arena_chat: unconfigured reports setup guidance without secrets", async () => {
  const restore = cleanEnv()
  try {
    process.env.ARENA_CREDENTIALS_FILE = path.join(tmp(), "does-not-exist.json")
    const out = await arenaChat({ prompt: "hi" })
    assert.match(out, /not configured/)
    assert.match(out, /NEVER paste credentials/)
  } finally {
    restore()
  }
})

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, "127.0.0.1", r))
  const p = s.address().port
  await new Promise((r) => s.close(r))
  return p
}

test("arena-proxy: /v1/models + non-streaming and streaming chat completions", async () => {
  const restore = cleanEnv()
  const { server, baseUrl } = await startMockArena()
  const port = await freePort()
  const env = { ...process.env }
  for (const k of ENV_KEYS) delete env[k]
  Object.assign(env, {
    ARENA_WEB_BASE_URL: baseUrl,
    ARENA_COOKIE: "arena-auth-prod-v1.0=AAA; arena-auth-prod-v1.1=BBB",
    ARENA_CREDENTIALS_FILE: path.join(tmp(), "c.json"),
  })
  const proc = spawn(process.execPath, [path.join(ROOT, "src/arena-proxy.mjs"), "--port", String(port)], { cwd: ROOT, env })
  try {
    let up = false
    for (let i = 0; i < 50 && !up; i++) {
      try { up = (await fetch(`http://127.0.0.1:${port}/health`)).ok } catch {}
      if (!up) await new Promise((r) => setTimeout(r, 200))
    }
    assert.ok(up, "proxy did not come up")
    const models = await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json()
    const ids = models.data.map((m) => m.id)
    assert.ok(ids.includes("model-a") && ids.includes("pic-model"), `unexpected models: ${ids}`)

    const done = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "model-a", messages: [{ role: "user", content: "hi" }] }),
    })).json()
    assert.equal(done.choices[0].message.content, "Hello world")
    assert.equal(done.model, "model-a")

    const streamed = await (await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })).text()
    assert.match(streamed, /Hello /)
    assert.match(streamed, /\[DONE\]/)
  } finally {
    proc.kill("SIGKILL")
    server.close()
    restore()
  }
})
