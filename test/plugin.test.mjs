// xiaochengxu-bridge 单元测试：导出契约、模型、桥接核心（仅流式）、token 估算、限流保护。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as mod from "../opencode.mjs"
import { createBridge, estimateInputTokens } from "../src/bridge.mjs"
import { ALLOWED_MODELS, PROVIDER_ID, staticModel, runtimeModel, normalizeModel } from "../src/constants.mjs"

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

test("entry exports only plugin functions", () => {
  const exports = Object.keys(mod)
  assert.deepEqual(exports, ["WmpBridgePlugin"])
  assert.equal(typeof mod.WmpBridgePlugin, "function")
})

test("package.json metadata is consistent", () => {
  assert.equal(PKG.name, "xiaochengxu-bridge")
  assert.equal(PKG.main, "./opencode.mjs")
  assert.equal(PKG.exports["."], "./opencode2.mjs")
  assert.ok(PKG.keywords.includes("magpie-plugin"))
  assert.ok(PKG.magpie.summary.zh && PKG.magpie.summary.en)
  assert.ok(PKG.files.includes("miniprogram"))
  assert.ok(PKG.files.includes("page"))
})

test("allowed models are the three growth-plan free models", () => {
  assert.deepEqual(ALLOWED_MODELS, ["hy4-flash", "hy4", "deepseek-v4.1-flash-1214"])
  for (const id of ALLOWED_MODELS) {
    const s = staticModel(id)
    assert.equal(s.limit.context, 128000)
    assert.equal(s.tool_call, true)
    const r = runtimeModel(id)
    assert.equal(r.id, id)
    assert.equal(r.capabilities.toolcall, true)
    assert.equal(r.capabilities.input.text, true)
    assert.equal(r.capabilities.input.image, true)
    assert.equal(r.api.id, id)
  }
})

test("normalizeModel strips provider prefixes", () => {
  assert.equal(normalizeModel("xiaochengxu/hy4-flash"), "hy4-flash")
  assert.equal(normalizeModel("cloudbase/hy4"), "hy4")
  assert.equal(normalizeModel("deepseek-v4.1-flash-1214"), "deepseek-v4.1-flash-1214")
  assert.equal(normalizeModel("meiyu-ai/hy4-flash"), "hy4-flash")
})

test("maxInputTokens can be overridden per bridge config", async () => {
  const bridge = createBridge({ port: 0, maxInputTokens: 50000 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "中".repeat(52000) }], stream: true }),
    })
    assert.equal(r.status, 413)
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("estimateInputTokens: CJK ≈ 1 token/char, English ≈ 0.25 token/char", () => {
  const zh = estimateInputTokens({ messages: [{ role: "user", content: "中".repeat(1000) }] })
  assert.ok(zh >= 990 && zh <= 1010, `zh=${zh}`)
  const en = estimateInputTokens({ messages: [{ role: "user", content: "a".repeat(4000) }] })
  assert.ok(en >= 990 && en <= 1010, `en=${en}`)
  const img = estimateInputTokens({ messages: [{ role: "user", content: [{ type: "image_url" }] }] })
  assert.equal(img, 1000)
})

test("bridge: rejects non-streaming chat with 400", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.equal(body.error.code, "STREAM_REQUIRED")
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("bridge: true streaming forwards chunks as they arrive", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const chatPromise = fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    let task = null
    for (let i = 0; i < 30 && !task; i++) {
      task = (await (await fetch(`${base}/bridge/poll`)).json()).task
      if (!task) await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(task.kind, "chat-stream")
    assert.deepEqual(task.payload.thinking, { type: "disabled" })
    const chunk = (data) => fetch(`${base}/bridge/chunk`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, data }),
    })
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: { content: "你" }, finish_reason: null }] }))
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: { content: "好" }, finish_reason: null }] }))
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }))
    await chunk("[DONE]")
    await fetch(`${base}/bridge/result`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, ok: true }),
    })
    const res = await chatPromise
    const text = await res.text()
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    assert.ok(text.includes('"content":"你"'))
    assert.ok(text.includes('"content":"好"'))
    assert.ok(text.includes('"finish_reason":"stop"'))
    assert.ok(text.includes('"usage"'))
    assert.ok(text.trim().endsWith("data: [DONE]"))
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("bridge: streaming tool_calls chunks pass through", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const chatPromise = fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-1214",
        messages: [{ role: "user", content: "查天气" }],
        tools: [{ type: "function", function: { name: "get_weather", description: "天气", parameters: { type: "object", properties: { city: { type: "string" } } } } }],
        stream: true,
      }),
    })
    let task = null
    for (let i = 0; i < 30 && !task; i++) {
      task = (await (await fetch(`${base}/bridge/poll`)).json()).task
      if (!task) await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(task.payload.tools.length, 1)
    const chunk = (data) => fetch(`${base}/bridge/chunk`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, data }),
    })
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_weather", arguments: "" } }] } }] }))
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"city\":\"北京\"}" } }] } }] }))
    await chunk(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }))
    await chunk("[DONE]")
    const text = await (await chatPromise).text()
    assert.ok(text.includes('"name":"get_weather"'))
    assert.ok(text.includes('"finish_reason":"tool_calls"'))
    assert.ok(text.trim().endsWith("data: [DONE]"))
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("bridge: rejects disallowed model, oversized input, offline", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const r1 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    assert.equal(r1.status, 403)

    const r2 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "中".repeat(130000) }], stream: true }),
    })
    assert.equal(r2.status, 413)

    const r3 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    assert.equal(r3.status, 503)
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("bridge: usage query still goes through /bridge/result", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    // 小程序先轮询一次，标记 connected
    await fetch(`${base}/bridge/poll`)
    const p = bridge.requestUsage("env-1")
    let task = null
    for (let i = 0; i < 30 && !task; i++) {
      task = (await (await fetch(`${base}/bridge/poll`)).json()).task
      if (!task) await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(task.kind, "usage")
    assert.deepEqual(task.payload, { action: "usage", env: "env-1" })
    await fetch(`${base}/bridge/result`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, total: 100, used: 10, left: 90 }),
    })
    const value = await p
    assert.equal(value.total, 100)
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("plugin: config declares provider and static models; options keys valid", async () => {
  process.env.XIAOCHENGXU_BRIDGE_HOME = `/tmp/xiaochengxu-test-${Date.now()}`
  const plugin = await mod.WmpBridgePlugin({}, { port: 0 })
  const cfg = { provider: {} }
  await plugin.config(cfg)
  const provider = cfg.provider[PROVIDER_ID]
  assert.equal(provider.name, "Xiaochengxu Bridge")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.deepEqual(Object.keys(provider.models), ALLOWED_MODELS)
  for (const opt of plugin.auth.options) {
    assert.match(opt.key, /^[a-z0-9_-]{1,40}$/)
  }
  assert.equal(plugin.provider.id, PROVIDER_ID)
  mod.WmpBridgePlugin.stop?.()
})

test("cloud function only serves usage queries", () => {
  const src = readFileSync(new URL("../miniprogram/cloudfunctions/aiProxy/index.js", import.meta.url), "utf8")
  assert.ok(src.includes('action === "usage"'))
  assert.ok(!src.includes("generateText"))
  assert.ok(!src.includes("createModel"))
})
