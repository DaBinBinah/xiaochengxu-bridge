/**
 * 本地服务 HTTP 路由：除 OpenAI 兼容接口外，还给 Magpie 的插件页面提供
 * 状态查询与引导操作（自检 / 扫码登录 / 列环境 / 部署云函数 / 启动小程序）。
 *
 * 这里的接口只监听 127.0.0.1，不写任何登录态，只调用官方 CLI。
 */
import { dirname, join } from "node:path"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import {
  applyProjectConfig, deployFunction, devtoolsInstalled, functionInfo, isLoggedIn,
  listEnvs, openProject,
} from "./devtools.mjs"
import { loadState, patchState } from "./state.mjs"
import { CONNECTED_FRESH_MS } from "./constants.mjs"

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const UI_FILE = join(ROOT_DIR, "ui", "index.html")
const ICON_FILE = join(ROOT_DIR, "page", "icon.png")
const SVG_1PX = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' 

function json(res, status, body) {
  res.writeHead(status, { ...JSON_HEADERS, "access-control-allow-origin": "*" })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) throw Object.assign(new Error("body too large"), { status: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch {
    throw Object.assign(new Error("invalid json"), { status: 400 })
  }
}

/**
 * 在桥接服务上挂引导路由。
 * @param {import("node:http").Server} server 桥接 HTTP server
 * @param {{projectDir: string, idePort: number}} ctx
 */
export function attachGuideRoutes(server, ctx) {
  const listeners = server.listeners("request")
  const original = listeners[0]
  server.removeAllListeners("request")
  server.on("request", async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1")
    const p = url.pathname
    const origin = req.headers.origin
    const allowOrigin = origin === "null" || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(origin || "")) ? origin : undefined
    if (p === "/" && req.method === "GET") {
      try {
        const html = await readFile(UI_FILE, "utf8")
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "" })
        res.end(html)
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        res.end("page not found")
      }
      return
    }
    if (p === "/health" && req.method === "GET") {
      const headers = { ...JSON_HEADERS, ...(allowOrigin ? { "access-control-allow-origin": allowOrigin, vary: "Origin" } : {}) }
      res.writeHead(200, headers)
      res.end(JSON.stringify({ ok: true, service: "xiaochengxu-bridge" }))
      return
    }
    if (p === "/health.svg" && req.method === "GET") {
      const headers = { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store", ...(allowOrigin ? { "access-control-allow-origin": allowOrigin, vary: "Origin" } : {}) }
      res.writeHead(200, headers)
      res.end(SVG_1PX)
      return
    }
    if (p === "/icon.png" && req.method === "GET") {
      try {
        const buf = await readFile(ICON_FILE)
        res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
        res.end(buf)
      } catch {
        res.writeHead(404)
        res.end()
      }
      return
    }
    if (!p.startsWith("/guide/")) return original(req, res)
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type",
        "access-control-allow-methods": "GET,POST,OPTIONS",
      })
      res.end()
      return
    }
    try {
      if (p === "/guide/status" && req.method === "GET") return await guideStatus(res, ctx)
      if (p === "/guide/config" && req.method === "POST") return await guideConfig(req, res, ctx)
      if (p === "/guide/login-check" && req.method === "POST") return await guideLoginCheck(res, ctx)
      if (p === "/guide/envs" && req.method === "POST") return await guideEnvs(req, res, ctx)
      if (p === "/guide/deploy" && req.method === "POST") return await guideDeploy(req, res, ctx)
      if (p === "/guide/open" && req.method === "POST") return await guideOpen(res, ctx)
      if (p === "/guide/usage" && req.method === "GET") return await guideUsage(res, ctx)
      json(res, 404, { error: "not_found" })
    } catch (e) {
      json(res, e?.status ?? 500, { error: e?.message || String(e) })
    }
  })
}

async function guideStatus(res, ctx) {
  const state = await loadState()
  const installed = devtoolsInstalled()
  let login = false
  if (installed) login = (await isLoggedIn({ port: ctx.idePort })).login
  let bridge = { connected: false, queue: 0, pending: 0 }
  try {
    const r = await fetch(`http://127.0.0.1:${ctx.bridgePort}/bridge/status`, { signal: AbortSignal.timeout(2000) })
    bridge = await r.json()
  } catch {}
  json(res, 200, {
    version: ctx.version,
    devtoolsInstalled: installed,
    login,
    appid: state.appid || "",
    env: state.env || "",
    configured: Boolean(state.appid && state.env),
    deployed: Boolean(state.deployed),
    bridge,
    bridgePort: ctx.bridgePort,
    idePort: ctx.idePort,
    projectDir: ctx.projectDir,
    models: ctx.models,
  })
}

async function guideConfig(req, res, ctx) {
  const body = await readJson(req)
  const appid = String(body.appid || "").trim()
  const env = String(body.env || "").trim()
  if (!/^wx[0-9a-f]{16}$/i.test(appid)) return json(res, 400, { error: "AppID 格式不对（应为 wx 开头的 18 位）" })
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(env)) return json(res, 400, { error: "云环境 ID 格式不对" })
  const applied = await applyProjectConfig({ project: ctx.projectDir, appid, env, port: ctx.bridgePort })
  if (!applied.ok) return json(res, 500, { error: applied.error })
  await patchState({ appid, env })
  json(res, 200, { ok: true, appid, env })
}

async function guideLoginCheck(res, ctx) {
  const r = await isLoggedIn({ port: ctx.idePort })
  json(res, 200, { login: r.login, error: r.error })
}

async function guideEnvs(req, res, ctx) {
  const body = await readJson(req)
  const state = await loadState()
  const appid = String(body.appid || state.appid || "").trim()
  if (!appid) return json(res, 400, { error: "先填 AppID" })
  const r = await listEnvs({ appid, port: ctx.idePort })
  json(res, 200, { envs: r.envs, error: r.ok ? undefined : (r.error || r.raw.slice(-300)) })
}

async function guideDeploy(req, res, ctx) {
  const body = await readJson(req)
  const state = await loadState()
  const env = String(body.env || state.env || "").trim()
  if (!env) return json(res, 400, { error: "先填云环境 ID" })
  let r = await deployFunction({ env, project: ctx.projectDir, port: ctx.idePort })
  if (!r.ok && /Updating/.test(r.raw || r.error || "")) {
    await new Promise((resolve) => setTimeout(resolve, 15000))
    r = await deployFunction({ env, project: ctx.projectDir, port: ctx.idePort })
  }
  if (!r.ok) return json(res, 502, { error: r.error || r.raw.slice(-500) })
  const info = await functionInfo({ env, project: ctx.projectDir, port: ctx.idePort })
  await patchState({ deployed: Boolean(info.active) })
  json(res, 200, { ok: true, active: info.active })
}

async function guideUsage(res, ctx) {
  try {
    const state = await loadState()
    const env = String(state.env || "").trim()
    if (!env) return json(res, 200, { error: "还没有配置云环境" })
    if (typeof ctx.getUsage !== "function") return json(res, 200, { error: "用量查询不可用" })
    const value = await ctx.getUsage(env)
    json(res, 200, value)
  } catch (e) {
    json(res, 200, { error: e?.message || String(e) })
  }
}

async function guideOpen(res, ctx) {
  const r = await openProject({ project: ctx.projectDir, port: ctx.idePort })
  if (!r.ok) return json(res, 502, { error: r.error || r.raw.slice(-500) })
  json(res, 200, { ok: true })
}
