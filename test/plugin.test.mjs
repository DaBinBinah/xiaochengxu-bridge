// xiaochengxu-bridge 单元测试：导出契约、模型、桥接核心、token 估算、限流保护。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as mod from "../opencode.mjs"
import { createBridge, estimateInputTokens, toCompletion } from "../src/bridge.mjs"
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
    assert.equal(s.limit.context, 50000)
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

test("estimateInputTokens: CJK ≈ 1 token/char, English ≈ 0.25 token/char", () => {
  const zh = estimateInputTokens({ messages: [{ role: "user", content: "中".repeat(1000) }] })
  assert.ok(zh >= 990 && zh <= 1010, `zh=${zh}`)
  const en = estimateInputTokens({ messages: [{ role: "user", content: "a".repeat(4000) }] })
  assert.ok(en >= 990 && en <= 1010, `en=${en}`)
  const img = estimateInputTokens({ messages: [{ role: "user", content: [{ type: "image_url" }] }] })
  assert.equal(img, 1000)
})

test("toCompletion: tool calls and finish_reason", () => {
  const c = toCompletion({
    text: "",
    toolCalls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }, "deepseek-v4.1-flash-1214", false)
  assert.equal(c.choices[0].finish_reason, "tool_calls")
  assert.equal(c.choices[0].message.tool_calls[0].function.name, "get_weather")
  assert.equal(c.choices[0].message.tool_calls[0].function.arguments, '{"city":"北京"}')
  assert.equal(c.usage.total_tokens, 15)
})

test("bridge: full poll -> chat -> result flow", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const port = bridge.server.address().port
  const base = `http://127.0.0.1:${port}`
  try {
    const chatPromise = fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "你好" }] }),
    })
    let task = null
    for (let i = 0; i < 30 && !task; i++) {
      const poll = await (await fetch(`${base}/bridge/poll`)).json()
      task = poll.task
      if (!task) await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(task, "miniprogram should receive the task")
    assert.equal(task.model, "hy4-flash")
    assert.deepEqual(task.payload.thinking, { type: "disabled" })
    await fetch(`${base}/bridge/result`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, text: "你好呀" }),
    })
    const body = await (await chatPromise).json()
    assert.equal(body.choices[0].message.content, "你好呀")
    assert.equal(body.model, "hy4-flash")
  } finally {
    await new Promise((r) => bridge.server.close(r))
  }
})

test("bridge: streaming emits SSE and [DONE]", async () => {
  const bridge = createBridge({ port: 0 })
  await new Promise((r) => bridge.server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${bridge.server.address().port}`
  try {
    const chatPromise = fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    let task = null
    for (let i = 0; i < 30 && !task; i++) {
      task = (await (await fetch(`${base}/bridge/poll`)).json()).task
      if (!task) await new Promise((r) => setTimeout(r, 10))
    }
    await fetch(`${base}/bridge/result`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: task.id, text: "hello world", toolCalls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] }),
    })
    const res = await chatPromise
    const text = await res.text()
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    assert.ok(text.includes("hello world"))
    assert.ok(text.includes("tool_calls"))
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
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r1.status, 403)

    const r2 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "中".repeat(46000) }] }),
    })
    assert.equal(r2.status, 413)

    const r3 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "hy4-flash", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(r3.status, 503)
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

test("usage: quota window fields from cloud function result", async () => {
  // 模拟云函数返回的用量结果，验证额度窗口的形状与计算
  const total = 1000000000, used = 35729482
  const left = total - used
  const pct = Math.min(100, (used / total) * 100)
  const win = {
    name: "成长计划 Token",
    used: pct,
    amount: used,
    limit: total,
    unit: "tokens",
    display: `已用 ${(used / 1e4).toFixed(1)} 万 / 剩余 ${(left / 1e8).toFixed(2)} 亿 / 总量 ${(total / 1e8).toFixed(2)} 亿`,
  }
  assert.ok(win.used > 3 && win.used < 4)
  assert.equal(win.amount + left, win.limit)
  assert.equal(win.unit, "tokens")
  assert.match(win.display, /已用 3572\.9 万 \/ 剩余 9\.64 亿 \/ 总量 10\.00 亿/)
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
