#!/usr/bin/env node
// arena-web: talk to arena.ai with YOUR OWN signed-in session (cookie/token mode).
//
// This is the OPTIONAL, unofficial path. It uses arena.ai's web endpoints
// (/nextjs-api/...) with your account's session cookies — the same cookies
// your browser holds after you sign in at arena.ai. It is NOT the official
// Arena API (no api.arena.ai, no API key) and NOT part of the bridge
// transports: the bridge (git/poll/UI) still moves task bundles; this
// module only adds "chat with Arena from this machine" (provider proxy +
// arena_chat plugin tool).
//
// Credential sources, in order:
//   1. env ARENA_COOKIE            – raw Cookie header (include BOTH
//                                    arena-auth-prod-v1.0 and .1 !)
//   2. env ARENA_AUTH_V10/.1       – the two chunks separately
//   3. env ARENA_AUTH_TOKEN        – one combined token (re-chunked on send)
//   4. credentials file            – $ARENA_CREDENTIALS_FILE or
//                                    ~/.config/larpcode-arena-ext/credentials.json
//                                    { "email", "password", "cookie" } (written 0600)
//   5. env ARENA_EMAIL/ARENA_PASSWORD – used to (re)sign-in automatically
//
// NEVER paste credentials into chat, commit them, or send them anywhere
// except arena.ai itself. This code never logs cookie/password values.
//
// Known limits (see README "Token mode"): chat sends are gated upstream by
// reCAPTCHA v3 — pure-HTTP sends carry an empty token and may be rejected
// depending on IP/reputation; the web chat is not native-tool-calling
// shaped, so this is a chat/consult backend, not a full coding-agent loop.

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const DEFAULT_BASE_URL = "https://arena.ai"
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

export class ArenaAuthError extends Error {}
export class ArenaRecaptchaError extends Error {}
export class ArenaHttpError extends Error {
  constructor(status, snippet) {
    super(`arena.ai HTTP ${status}${snippet ? `: ${snippet}` : ""}`)
    this.status = status
  }
}

export function credentialsPath() {
  if (process.env.ARENA_CREDENTIALS_FILE) return process.env.ARENA_CREDENTIALS_FILE
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32"
      ? path.join(os.homedir(), ".config")
      : path.join(os.homedir(), ".config"))
  return path.join(base, "larpcode-arena-ext", "credentials.json")
}

export function loadCredentialsFile(p = credentialsPath()) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"))
  } catch {
    return {}
  }
}

export function saveCredentialsFile(creds, p = credentialsPath()) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(tmp, p)
  try { fs.chmodSync(p, 0o600) } catch {}
}

// --- cookie handling -------------------------------------------------------

export function parseCookieHeader(header) {
  const map = new Map()
  for (const part of String(header ?? "").split(";")) {
    const i = part.indexOf("=")
    if (i <= 0) continue
    map.set(part.slice(0, i).trim(), part.slice(i + 1).trim())
  }
  return map
}

export function serializeCookies(map) {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
}

/** Values of .0 + .1 concatenate server-side; any split point round-trips. */
export function chunkCombinedToken(token, chunkSize = 4000) {
  const map = new Map()
  if (token.length <= chunkSize) {
    map.set("arena-auth-prod-v1", token)
  } else {
    map.set("arena-auth-prod-v1.0", token.slice(0, chunkSize))
    map.set("arena-auth-prod-v1.1", token.slice(chunkSize))
  }
  return map
}

export function cookiesFromEnvOrFile(fileCreds = {}) {
  const env = process.env
  if (env.ARENA_COOKIE) return { map: parseCookieHeader(env.ARENA_COOKIE), source: "env ARENA_COOKIE" }
  if (env.ARENA_AUTH_V10 || env.ARENA_AUTH_V11) {
    const map = new Map()
    if (env.ARENA_AUTH_V10) map.set("arena-auth-prod-v1.0", env.ARENA_AUTH_V10)
    if (env.ARENA_AUTH_V11) map.set("arena-auth-prod-v1.1", env.ARENA_AUTH_V11)
    return { map, source: "env ARENA_AUTH_V10/V11" }
  }
  if (env.ARENA_AUTH_TOKEN) return { map: chunkCombinedToken(env.ARENA_AUTH_TOKEN), source: "env ARENA_AUTH_TOKEN" }
  if (fileCreds.cookie) return { map: parseCookieHeader(fileCreds.cookie), source: `credentials file ${credentialsPath()}` }
  return { map: new Map(), source: null }
}

// --- uuidv7 (Arena session/message ids are time-ordered) -------------------

export function uuidv7() {
  const b = randomBytes(16)
  const ms = Date.now()
  b[0] = (ms / 2 ** 40) & 0xff
  b[1] = (ms / 2 ** 32) & 0xff
  b[2] = (ms / 2 ** 24) & 0xff
  b[3] = (ms / 2 ** 16) & 0xff
  b[4] = (ms / 2 ** 8) & 0xff
  b[5] = ms & 0xff
  b[6] = (b[6] & 0x0f) | 0x70
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// --- prompt flattening -----------------------------------------------------

export function flattenMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("messages: non-empty array required")
  const textOf = (m) => {
    const c = m.content
    if (typeof c === "string") return c
    if (Array.isArray(c)) {
      const parts = []
      for (const p of c) {
        if (p.type === "text") parts.push(p.text ?? "")
        else if (p.type === "image_url" || p.type === "image")
          throw new Error("image parts are not supported in arena-web token mode (v1)")
        else if (typeof p.text === "string") parts.push(p.text)
      }
      return parts.join("\n")
    }
    return c == null ? "" : String(c)
  }
  const sys = messages.filter((m) => m.role === "system").map(textOf).filter(Boolean)
  const turns = messages.filter((m) => m.role !== "system")
  if (turns.length === 1 && turns[0].role === "user" && sys.length === 0) return textOf(turns[0])
  const lines = []
  if (sys.length) lines.push(sys.join("\n\n"))
  for (const m of turns) {
    const who = m.role === "assistant" ? "Assistant" : m.role === "tool" ? "Tool result" : "User"
    lines.push(`${who}: ${textOf(m)}`)
  }
  lines.push("Assistant:")
  return lines.join("\n\n")
}

// --- stream parsing (a0: answer, ag: reasoning, ad: finish, a3: error) -----

export function parseStreamLine(raw, state) {
  let line = String(raw).trim()
  if (line.startsWith("data:")) line = line.slice(5).trim()
  if (!line) return []
  const events = []
  if (line.startsWith("ag:")) {
    try {
      const chunk = JSON.parse(line.slice(3))
      if (typeof chunk === "string") { state.reasoning += chunk; events.push({ kind: "reasoning", text: chunk }) }
    } catch {}
  } else if (line.startsWith("a0:")) {
    try {
      const chunk = JSON.parse(line.slice(3))
      if (typeof chunk === "string") { state.text += chunk; events.push({ kind: "content", text: chunk }) }
    } catch {}
  } else if (line.startsWith("a3:")) {
    try { state.errors.push(JSON.parse(line.slice(3))) } catch { state.errors.push(line.slice(3)) }
  } else if (line.startsWith("ad:")) {
    try { state.finishReason = JSON.parse(line.slice(3)).finishReason ?? "stop" } catch {}
  } else if (line.startsWith("ac:")) {
    // citation deltas: ignored in v1 (text answer unaffected)
  } else if (line.startsWith("{")) {
    // Tolerate plain OpenAI-style chunks from proxies/newer endpoints.
    try {
      const obj = JSON.parse(line)
      const delta = obj.choices?.[0]?.delta
      const t = delta?.content ?? delta?.reasoning_content
      if (typeof t === "string" && t) {
        if (delta.reasoning_content) { state.reasoning += t; events.push({ kind: "reasoning", text: t }) }
        else { state.text += t; events.push({ kind: "content", text: t }) }
      }
      if (obj.choices?.[0]?.finish_reason) state.finishReason = obj.choices[0].finish_reason
    } catch {}
  }
  return events
}

// --- client ----------------------------------------------------------------

export class ArenaWebClient {
  /**
   * opts: { baseUrl, email, password, cookieHeader, credentialsFile, fetchImpl }
   * Falls back to env/file resolution when opts fields are absent.
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.ARENA_WEB_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/$/, "")
    this.credentialsFile = opts.credentialsFile ?? credentialsPath()
    this.fileCreds = opts.credentials != null ? opts.credentials : loadCredentialsFile(this.credentialsFile)
    this.email = opts.email ?? process.env.ARENA_EMAIL ?? this.fileCreds.email ?? ""
    this.password = opts.password ?? process.env.ARENA_PASSWORD ?? this.fileCreds.password ?? ""
    this.fetchImpl = opts.fetchImpl ?? fetch
    const fromEnv = cookiesFromEnvOrFile(this.fileCreds)
    this.cookies = opts.cookieHeader ? parseCookieHeader(opts.cookieHeader) : fromEnv.map
    this.cookieSource = opts.cookieHeader ? "explicit cookieHeader" : fromEnv.source
    this.catalogCache = null
    this.catalogAt = 0
  }

  hasCredentials() {
    return Boolean(this.email && this.password)
  }

  authSource() {
    if (this.cookies.size) return this.cookieSource ?? "cookies"
    if (this.hasCredentials()) return "email/password (will sign in)"
    return null
  }

  headers(extra = {}) {
    const h = {
      "User-Agent": UA,
      Origin: this.baseUrl,
      Referer: `${this.baseUrl}/?mode=direct`,
      ...extra,
    }
    if (this.cookies.size) h.Cookie = serializeCookies(this.cookies)
    return h
  }

  async signIn() {
    if (!this.hasCredentials()) {
      throw new ArenaAuthError(
        "no Arena session and no email/password configured. Set ARENA_EMAIL/ARENA_PASSWORD, " +
          `ARENA_COOKIE (raw header incl. arena-auth-prod-v1.0 + .1), or ${this.credentialsFile}`,
      )
    }
    const res = await this.fetchImpl(`${this.baseUrl}/nextjs-api/sign-in/email`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json", Accept: "*/*" }),
      body: JSON.stringify({ email: this.email, password: this.password, shouldLinkHistory: true }),
    })
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []
    for (const sc of setCookies) {
      const first = sc.split(";")[0]
      const i = first.indexOf("=")
      if (i > 0) this.cookies.set(first.slice(0, i).trim(), first.slice(i + 1).trim())
    }
    let data = null
    try { data = await res.json() } catch {}
    if (res.status !== 200 || !data?.success) {
      const hint = data?.requiresVerification ? " (Arena wants email verification first — verify in your browser, then retry)" : ""
      throw new ArenaAuthError(`Arena sign-in failed (HTTP ${res.status})${hint}`)
    }
    this.cookieSource = "signed in just now"
    // Persist like a good citizen: 0600, merged with known email/password, no logging.
    try {
      saveCredentialsFile(
        { email: this.email, password: this.password, cookie: serializeCookies(this.cookies) },
        this.credentialsFile,
      )
    } catch {}
    return data
  }

  async ensureSession() {
    if (!this.cookies.size) await this.signIn()
  }

  async request(pathname, init = {}, { retryAuth = true } = {}) {
    await this.ensureSession()
    let res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
      ...init,
      headers: this.headers(init.headers ?? {}),
    })
    if (res.status === 401 && retryAuth && this.hasCredentials()) {
      await this.signIn()
      res = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        ...init,
        headers: this.headers(init.headers ?? {}),
      })
    }
    return res
  }

  async listModels({ force = false } = {}) {
    const now = Date.now()
    if (!force && this.catalogCache && now - this.catalogAt < 5 * 60 * 1000) return this.catalogCache
    const res = await this.request("/nextjs-api/model-catalog", { method: "GET" })
    if (!res.ok) throw new ArenaHttpError(res.status, (await res.text().catch(() => "")).slice(0, 200))
    const catalog = await res.json()
    const models = []
    const sections = Array.isArray(catalog) ? catalog : catalog?.models ?? []
    for (const section of sections) {
      for (const m of section.models ?? []) {
        if (m?.id) models.push({ ...m, arena: section.arena ?? null })
      }
    }
    this.catalogCache = models
    this.catalogAt = now
    return models
  }

  resolveModel(models, wanted) {
    if (!wanted) {
      const chatText = models.find(
        (m) => m.arena === "chat" && m.capabilities?.outputCapabilities?.text,
      )
      return chatText ?? models[0] ?? null
    }
    const byId = models.find((m) => m.id === wanted)
    if (byId) return byId
    const exact = models.filter((m) => m.publicName === wanted)
    const pool = exact.length ? exact : models.filter((m) => (m.publicName ?? "").toLowerCase() === String(wanted).toLowerCase())
    if (!pool.length) return null
    return (
      pool.find((m) => m.capabilities?.outputCapabilities?.text) ??
      pool.find((m) => m.arena === "chat") ??
      pool[0]
    )
  }

  /**
   * One stateless chat turn. messages: OpenAI-shaped [{role, content}].
   * onDelta({kind:"content"|"reasoning", text}) called per stream chunk.
   * Returns { text, reasoning, finishReason, model (publicName), modelId }.
   */
  async chat({ messages, model, onDelta, signal } = {}) {
    const prompt = flattenMessages(messages)
    const models = await this.listModels()
    const entry = this.resolveModel(models, model)
    if (!entry) {
      const names = [...new Set(models.map((m) => m.publicName).filter(Boolean))].slice(0, 20)
      throw new Error(`unknown Arena model "${model ?? ""}". Available public names include: ${names.join(", ")}`)
    }
    const payload = {
      id: uuidv7(),
      mode: "direct-battle",
      modelAId: entry.id,
      userMessageId: uuidv7(),
      modelAMessageId: uuidv7(),
      userMessage: { content: prompt, experimental_attachments: [], metadata: {} },
      modality: "chat",
      recaptchaV3Token: process.env.ARENA_RECAPTCHA_TOKEN ?? "",
    }
    const res = await this.request(
      "/nextjs-api/stream/create-evaluation",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify(payload),
        signal,
      },
      {},
    )
    if (res.status === 401) throw new ArenaAuthError("Arena session rejected (401) after retry — cookie may be expired/revoked; re-sign-in or paste a fresh Cookie header")
    if (!res.ok || !res.body) {
      const snippet = (await res.text().catch(() => "")).slice(0, 300)
      if (/recaptcha/i.test(snippet)) throw new ArenaRecaptchaError(`Arena rejected the send (reCAPTCHA, HTTP ${res.status}). Pure-HTTP token mode carries no reCAPTCHA token; try from your home IP, or see README token-mode limits.`)
      throw new ArenaHttpError(res.status, snippet)
    }
    const state = { text: "", reasoning: "", errors: [], finishReason: null }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        for (const ev of parseStreamLine(line, state)) onDelta?.(ev)
      }
    }
    if (buf.trim()) for (const ev of parseStreamLine(buf, state)) onDelta?.(ev)
    if (state.errors.length) {
      const detail = state.errors.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("; ").slice(0, 500)
      if (/recaptcha/i.test(detail)) {
        throw new ArenaRecaptchaError(`Arena stream error (reCAPTCHA): ${detail}. Pure-HTTP token mode has no reCAPTCHA token — see README token-mode limits.`)
      }
      throw new Error(`Arena stream error: ${detail}`)
    }
    return {
      text: state.text,
      reasoning: state.reasoning,
      finishReason: state.finishReason ?? "stop",
      model: entry.publicName ?? entry.id,
      modelId: entry.id,
    }
  }
}

export function createClient(opts = {}) {
  return new ArenaWebClient(opts)
}

// --- CLI -------------------------------------------------------------------

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const client = createClient()
  try {
    if (cmd === "check") {
      const source = client.authSource()
      console.log(`credentials file: ${client.credentialsFile}`)
      console.log(`auth source: ${source ?? "(none — set ARENA_EMAIL/ARENA_PASSWORD or ARENA_COOKIE)"}`)
      console.log(`base URL: ${client.baseUrl}`)
      const models = await client.listModels({ force: true })
      console.log(`session OK — model catalog reachable (${models.length} model entries)`)
    } else if (cmd === "models") {
      const models = await client.listModels()
      const seen = new Set()
      for (const m of models) {
        const name = m.publicName ?? m.id
        if (seen.has(name)) continue
        seen.add(name)
        console.log(name)
      }
    } else if (cmd === "chat") {
      const prompt = rest.join(" ").trim()
      if (!prompt) throw new Error('usage: node src/arena-web.mjs chat "your prompt"')
      const model = process.env.ARENA_MODEL || undefined
      const out = await client.chat({ messages: [{ role: "user", content: prompt }], model })
      console.log(out.text)
      console.error(`[arena-web] model=${out.model} finish=${out.finishReason}`)
    } else {
      console.log(`usage:
  node src/arena-web.mjs check          # validate session + catalog (prints no secrets)
  node src/arena-web.mjs models         # list public model names
  node src/arena-web.mjs chat "<prompt>"# one-shot chat (ARENA_MODEL to pick a model)`)
      process.exit(cmd ? 2 : 0)
    }
  } catch (e) {
    console.error("[arena-web] error:", e.message)
    process.exit(1)
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
