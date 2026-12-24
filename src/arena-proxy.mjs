#!/usr/bin/env node
// arena-proxy: a tiny loopback-only OpenAI-compatible API in front of
// arena-web (your signed-in arena.ai session). Point LarpCode/OpenCode at
// it as a custom provider:
//
//   { "provider": { "arena-web": {
//       "npm": "@ai-sdk/openai-compatible",
//       "name": "Arena (my account, cookie mode)",
//       "options": { "baseURL": "http://127.0.0.1:8321/v1",
//                    "apiKey": "{env:ARENA_PROXY_KEY}" },
//       "models": { "<publicName>": { "name": "<publicName>" } } } } }
//
// or just use the arena_chat plugin tool inside LarpCode and skip the proxy.
//
// Limits (honest): web chat upstream is not native-tool-calling shaped, so
// `tools` in requests are ignored and answers are plain text (+ reasoning
// streamed as reasoning_content when present). Good for chat/Q&A sessions
// and consults; agent loops that live on tool calls should use a real
// provider, with arena_* bridge tools doing the local work.
// Requests are serialized (ARENA_PROXY_CONCURRENCY to change) — upstream
// web sessions are single-conversation shaped.

import http from "node:http"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createClient } from "./arena-web.mjs"

const log = (...a) => console.log("[arena-proxy]", ...a)

function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`)
      return argv[++i]
    }
    switch (a) {
      case "--port": o.port = Number(next()); break
      case "--host": o.host = next(); break
      case "--help": case "-h": o.help = true; break
      default: throw new Error(`unknown argument: ${a}`)
    }
  }
  return o
}

export function startArenaProxy(opts = {}) {
  const port = opts.port ?? Number(process.env.ARENA_PROXY_PORT ?? 8321)
  const host = opts.host ?? process.env.ARENA_PROXY_HOST ?? "127.0.0.1"
  const client = opts.client ?? createClient()
  const proxyKey = process.env.ARENA_PROXY_KEY ?? ""
  const concurrency = Math.max(1, Number(process.env.ARENA_PROXY_CONCURRENCY ?? 1))

  // simple semaphore
  let inFlight = 0
  const queue = []
  const acquire = () => new Promise((resolve) => {
    if (inFlight < concurrency) { inFlight++; resolve() }
    else queue.push(resolve)
  })
  const release = () => {
    const next = queue.shift()
    if (next) next()
    else inFlight--
  }

  const authed = (req) => {
    if (!proxyKey) return true
    const h = req.headers.authorization ?? ""
    return h === `Bearer ${proxyKey}` || req.headers["x-api-key"] === proxyKey
  }

  const sendJson = (res, status, obj) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(obj))
  }
  const errBody = (message, type = "server_error", code = null) => ({
    error: { message, type, code },
  })

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    try {
      if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
        if (!authed(req)) return sendJson(res, 401, errBody("invalid proxy key", "invalid_request_error", "invalid_api_key"))
        const models = await client.listModels()
        const seen = new Set()
        const data = []
        for (const m of models) {
          const id = m.publicName ?? m.id
          if (!id || seen.has(id)) continue
          seen.add(id)
          data.push({ id, object: "model", owned_by: "arena-web", created: 0 })
        }
        return sendJson(res, 200, { object: "list", data })
      }

      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
        if (!authed(req)) return sendJson(res, 401, errBody("invalid proxy key", "invalid_request_error", "invalid_api_key"))
        let body = ""
        req.on("data", (c) => { body += c; if (body.length > 32 * 1024 * 1024) req.destroy() })
        req.on("end", async () => {
          let parsed
          try { parsed = JSON.parse(body) } catch { return sendJson(res, 400, errBody("invalid JSON body", "invalid_request_error")) }
          const { model, messages, stream } = parsed
          if (!Array.isArray(messages) || !messages.length) {
            return sendJson(res, 400, errBody("messages: non-empty array required", "invalid_request_error"))
          }
          await acquire()
          const id = `chatcmpl-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
          const created = Math.floor(Date.now() / 1000)
          try {
            if (stream) {
              res.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                connection: "keep-alive",
              })
              const chunk = (delta, finish = null) =>
                `data: ${JSON.stringify({
                  id, object: "chat.completion.chunk", created, model: model ?? "arena-web",
                  choices: [{ index: 0, delta, finish_reason: finish }],
                })}\n\n`
              res.write(chunk({ role: "assistant" }))
              const out = await client.chat({
                messages,
                model,
                onDelta: (ev) => {
                  if (ev.kind === "content") res.write(chunk({ content: ev.text }))
                  else if (ev.kind === "reasoning") res.write(chunk({ reasoning_content: ev.text }))
                },
              })
              res.write(chunk({}, out.finishReason === "stop" ? "stop" : out.finishReason))
              res.end("data: [DONE]\n\n")
            } else {
              const out = await client.chat({ messages, model })
              sendJson(res, 200, {
                id, object: "chat.completion", created, model: out.model,
                choices: [{
                  index: 0,
                  message: { role: "assistant", content: out.text },
                  finish_reason: out.finishReason ?? "stop",
                }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
              })
            }
          } catch (e) {
            const status = /reCAPTCHA|recaptcha/i.test(e.message) ? 502
              : /unknown Arena model|image parts/i.test(e.message) ? 400
              : /sign-in|session|no Arena session/i.test(e.message) ? 503
              : 502
            if (stream && !res.headersSent) sendJson(res, status, errBody(e.message))
            else if (stream && !res.writableEnded) {
              res.write(`data: ${JSON.stringify(errBody(e.message))}\n\n`)
              res.end("data: [DONE]\n\n")
            } else if (!res.headersSent) sendJson(res, status, errBody(e.message))
            log("request failed:", e.message)
          } finally {
            release()
          }
        })
        return
      }

      if (req.method === "GET" && url.pathname === "/health") {
        return sendJson(res, 200, { ok: true, authSource: client.authSource(), baseUrl: client.baseUrl })
      }
      sendJson(res, 404, errBody("not found", "invalid_request_error"))
    } catch (e) {
      if (!res.headersSent) sendJson(res, 500, errBody(e.message))
      else res.destroy()
    }
  })

  server.listen(port, host, () => {
    log(`listening on http://${host}:${port}/v1  (auth: ${client.authSource() ?? "NONE — set ARENA_EMAIL/ARENA_PASSWORD or ARENA_COOKIE"})`)
    log(`proxy key: ${proxyKey ? "required" : "not set (loopback trust only)"}, concurrency=${concurrency}`)
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
      log("WARNING: bound beyond loopback — anyone reachable can spend your Arena session. Set ARENA_PROXY_KEY and use TLS, or bind loopback.")
    }
    if (!client.authSource()) {
      log("WARNING: no credentials configured; requests will fail until ARENA_EMAIL/ARENA_PASSWORD or ARENA_COOKIE is set (see README token mode).")
    }
  })
  return server
}

function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error("[arena-proxy] error:", e.message)
    process.exit(2)
  }
  if (opts.help) {
    console.log(`arena-proxy — OpenAI-compatible loopback proxy over your arena.ai session

  node src/arena-proxy.mjs [--port 8321] [--host 127.0.0.1]

Env: ARENA_EMAIL/ARENA_PASSWORD | ARENA_COOKIE | ARENA_AUTH_TOKEN |
     ARENA_PROXY_KEY (optional client key) | ARENA_MODEL (default for tools)
See README "Token mode" — unofficial, chat-shaped, no native tool calling.`)
    return
  }
  startArenaProxy(opts)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
