/**
 * xiaochengxu-bridge 桥接核心（零依赖）。
 *
 * 对外：OpenAI Chat Completions 兼容（/v1/chat/completions、/v1/models）
 * 对内：小程序主动轮询 /bridge/poll 取任务，POST /bridge/result 回传结果
 *
 * 身份链路：小程序 wx.cloud.callFunction → 云函数带 user:{event,context}
 *          → 真实小程序用户身份调用 CloudBase AI，消耗成长计划免费额度。
 */
import http from "node:http"
import { ALLOWED_MODELS, CONNECTED_FRESH_MS, DEFAULT_MAX_INPUT_TOKENS, DEFAULT_REQUEST_TIMEOUT_MS } from "./constants.mjs"

function cors(res) {
  res.setHeader("access-control-allow-origin", "*")
  res.setHeader("access-control-allow-headers", "*")
  res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS")
}

function sendJson(res, status, obj) {
  cors(res)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(obj))
}

function err(status, message, code) {
  return { error: { message, type: "invalid_request_error", code: code ?? String(status) } }
}

/**
 * 粗略估算输入 token 数，防止撞成长计划「单次输入 ≤ 50k token」风控线。
 * 实测校准：英文 255500 字符 = 36540 prompt tokens → 约 7 字符/token；
 * 中文约 1~1.5 字符/token；JSON/代码约 3~4 字符/token。
 * 取偏保守的近似：CJK 1 字符≈1 token，其他 4 字符≈1 token，图片按 1000 token。
 */
export function estimateInputTokens(body) {
  let tokens = 0
  const countText = (text) => {
    if (typeof text !== "string") return
    for (const ch of text) {
      tokens += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? 1 : 0.25
    }
  }
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    const c = m?.content
    if (typeof c === "string") countText(c)
    else if (Array.isArray(c)) {
      for (const part of c) {
        if (typeof part?.text === "string") countText(part.text)
        if (part?.type === "image_url") tokens += 1000
      }
    }
    if (Array.isArray(m?.tool_calls)) tokens += JSON.stringify(m.tool_calls).length * 0.3
  }
  if (Array.isArray(body.tools)) tokens += JSON.stringify(body.tools).length * 0.3
  return Math.ceil(tokens)
}

/** 把云函数返回的 toolCalls 转成 OpenAI 形状。 */
function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  raw.forEach((call, index) => {
    const fn = call?.function ?? call
    const name = typeof fn?.name === "string" ? fn.name : ""
    if (!name) return
    let args = fn?.arguments
    if (typeof args !== "string") args = JSON.stringify(args ?? {})
    out.push({
      id: typeof call?.id === "string" && call.id ? call.id : `call_${Date.now().toString(36)}${index}`,
      type: "function",
      function: { name, arguments: args },
    })
  })
  return out
}

/** 把云函数返回转成 OpenAI Chat Completions 结构。 */
export function toCompletion(result, model, stream) {
  const text = typeof result?.text === "string" ? result.text : ""
  const content = text || (typeof result?.content === "string" ? result.content : "")
  const usage = result?.usage && typeof result.usage === "object" ? result.usage : undefined
  const toolCalls = normalizeToolCalls(result?.toolCalls)
  const reasoning = typeof result?.reasoningContent === "string" ? result.reasoningContent : ""
  const finishReason = toolCalls.length > 0 ? "tool_calls" : (result?.finishReason || "stop")
  const base = {
    id: result?.id || `chatcmpl-${Date.now().toString(36)}`,
    object: stream ? "chat.completion.chunk" : "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
  }
  if (!stream) {
    const message = { role: "assistant", content: toolCalls.length > 0 ? (content || null) : content }
    if (toolCalls.length > 0) message.tool_calls = toolCalls
    if (reasoning) message.reasoning_content = reasoning
    return {
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: finishReason }],
      ...(usage ? { usage } : {}),
    }
  }
  return { base, content, usage, toolCalls, reasoning, finishReason }
}

export function writeSse(res, completion) {
  const { base, content, usage, toolCalls = [], reasoning = "", finishReason = "stop" } = completion
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    "x-accel-buffering": "no",
  })
  const frame = (delta, finish = null, extra = {}) => {
    res.write(`data: ${JSON.stringify({
      id: base.id,
      object: "chat.completion.chunk",
      created: base.created,
      model: base.model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...extra,
    })}\n\n`)
  }
  frame({ role: "assistant", content: "" })
  if (reasoning) {
    for (let i = 0; i < reasoning.length; i += 200) frame({ reasoning_content: reasoning.slice(i, i + 200) })
  }
  for (let i = 0; i < content.length; i += 200) frame({ content: content.slice(i, i + 200) })
  toolCalls.forEach((call, index) => frame({ tool_calls: [{ index, ...call }] }, null))
  frame({}, finishReason, usage ? { usage } : {})
  res.write("data: [DONE]\n\n")
  res.end()
}

export function createBridge(cfg = {}) {
  const options = {
    port: cfg.port ?? 17890,
    allowedModels: cfg.allowedModels ?? ALLOWED_MODELS,
    maxInputTokens: cfg.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS,
    requestTimeoutMs: cfg.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  }
  const pending = new Map()
  const pendingUsage = new Map()
  const taskQueue = []
  let connected = false
  let lastSeen = 0
  let seq = 0
  let usageCache = null
  const USAGE_CACHE_MS = 20000

  /** 让小程序调用云函数的 usage 分支，返回成长计划 Token 用量（带 20 秒缓存）。 */
  const requestUsage = (env, timeoutMs = 15000) => {
    if (!connected || Date.now() - lastSeen > CONNECTED_FRESH_MS) {
      return Promise.reject(Object.assign(new Error("小程序未连接，无法查询用量"), { code: "BRIDGE_OFFLINE" }))
    }
    if (usageCache && Date.now() - usageCache.at < USAGE_CACHE_MS) return Promise.resolve(usageCache.value)
    return new Promise((resolve, reject) => {
      const id = `u${++seq}_${Date.now().toString(36)}`
      const task = { id, kind: "usage", createdAt: Date.now(), payload: { action: "usage", env: env || "" } }
      const timer = setTimeout(() => {
        pendingUsage.delete(id)
        reject(Object.assign(new Error("查询用量超时"), { code: "USAGE_TIMEOUT" }))
      }, timeoutMs)
      pendingUsage.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          if (value && !value.error) usageCache = { at: Date.now(), value }
          resolve(value)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      taskQueue.push(task)
    })
  }

  const makeTask = (body, model, rawModel) => ({
    id: `t${++seq}_${Date.now().toString(36)}`,
    createdAt: Date.now(),
    model,
    payload: {
      model,
      messages: body.messages,
      ...(typeof body.temperature === "number" ? { temperature: body.temperature } : {}),
      ...(typeof body.top_p === "number" ? { top_p: body.top_p } : {}),
      ...(typeof body.max_tokens === "number" ? { max_tokens: body.max_tokens } : {}),
      ...(Array.isArray(body.tools) ? { tools: body.tools } : {}),
      ...(body.tool_choice != null ? { tool_choice: body.tool_choice } : {}),
      // 混元默认开深度思考，小 max_tokens 时会输出空正文；默认关闭，除非客户端显式指定
      ...(body.thinking !== undefined
        ? { thinking: body.thinking }
        : (model === "hy4-flash" || model === "hy4") ? { thinking: { type: "disabled" } } : {}),
    },
    rawModel,
    stream: body.stream === true,
  })

  const failTask = (id, status, message, code) => {
    const task = pending.get(id)
    if (!task) return
    pending.delete(id)
    clearTimeout(task.timer)
    if (task.closed) return
    task.closed = true
    if (task.stream && task.res.headersSent) task.res.end()
    else sendJson(task.res, status, err(status, message, code))
  }

  const completeTask = (id, result) => {
    const usage = pendingUsage.get(id)
    if (usage) {
      pendingUsage.delete(id)
      usage.resolve(result)
      return
    }
    const task = pending.get(id)
    if (!task) return
    pending.delete(id)
    clearTimeout(task.timer)
    if (task.closed) return
    task.closed = true
    if (result?.error) {
      const msg = typeof result.error === "string" ? result.error : JSON.stringify(result.error)
      const code = result.code || "UPSTREAM_ERROR"
      sendJson(task.res, 502, err(502, `CloudBase via Mini Program: ${msg}`, code))
      return
    }
    if (task.stream && task.headersSent) {
      // 真流式：分片已逐个写出，这里只补收尾帧
      const res = task.res
      if (!task.doneSent) {
        res.write(`data: ${JSON.stringify({
          id: task.sseId, object: "chat.completion.chunk", created: task.created,
          model: task.rawModel,
          choices: [{ index: 0, delta: {}, finish_reason: result?.finishReason || "stop" }],
          ...(task.usage ? { usage: task.usage } : {}),
        })}\n\n`)
        res.write("data: [DONE]\n\n")
        task.doneSent = true
      }
      res.end()
      return
    }
    const completion = toCompletion(result, task.rawModel, task.stream)
    if (task.stream) writeSse(task.res, completion)
    else sendJson(task.res, 200, completion)
  }

  /** 真流式：小程序把 streamText 的原始事件逐个转发过来，这里原样改写成 OpenAI SSE。 */
  const streamChunk = (id, data) => {
    const task = pending.get(id)
    if (!task || !task.stream || task.closed) return false
    const res = task.res
    if (!task.headersSent) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      })
      task.headersSent = true
      task.sseId = `chatcmpl-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
      task.created = Math.floor(Date.now() / 1000)
      res.write(`data: ${JSON.stringify({
        id: task.sseId, object: "chat.completion.chunk", created: task.created,
        model: task.rawModel, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
      })}\n\n`)
    }
    if (data === "[DONE]") {
      if (!task.doneSent) {
        if (!task.finishForwarded) {
          res.write(`data: ${JSON.stringify({
            id: task.sseId, object: "chat.completion.chunk", created: task.created,
            model: task.rawModel,
            choices: [{ index: 0, delta: {}, finish_reason: task.finishReason || "stop" }],
            ...(task.usage ? { usage: task.usage } : {}),
          })}\n\n`)
        }
        res.write("data: [DONE]\n\n")
        task.doneSent = true
      }
      return true
    }
    let parsed
    try { parsed = typeof data === "string" ? JSON.parse(data) : data } catch { parsed = null }
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.choices)) {
      // 上游原始 OpenAI chunk：改写 id/model 后转发
      if (parsed.usage && typeof parsed.usage === "object") task.usage = parsed.usage
      const chunk = { ...parsed, id: task.sseId, created: task.created, model: task.rawModel }
      const fr = chunk.choices.find(c => c && typeof c.finish_reason === "string" && c.finish_reason)
      if (fr) { task.finishReason = fr.finish_reason; task.finishForwarded = true }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      return true
    }
    // 纯文本增量（兼容非 JSON 的 data）
    const text = typeof data === "string" ? data : JSON.stringify(data ?? "")
    if (text) {
      res.write(`data: ${JSON.stringify({
        id: task.sseId, object: "chat.completion.chunk", created: task.created, model: task.rawModel,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      })}\n\n`)
    }
    return true
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${options.port}`)
    const p = url.pathname

    if (req.method === "OPTIONS") {
      cors(res)
      res.writeHead(204)
      res.end()
      return
    }

    // --- 小程序侧接口 ---
    if (p === "/bridge/status" && req.method === "GET") {
      sendJson(res, 200, {
        connected: connected && Date.now() - lastSeen <= CONNECTED_FRESH_MS,
        queue: taskQueue.length,
        pending: pending.size,
        lastSeen: lastSeen ? new Date(lastSeen).toISOString() : null,
        models: options.allowedModels,
      })
      return
    }

    if (p === "/bridge/poll") {
      connected = true
      lastSeen = Date.now()
      if (req.method === "POST") {
        let raw = ""
        for await (const chunk of req) raw += chunk
        let body = {}
        try { body = JSON.parse(raw || "{}") } catch {}
        const task = taskQueue.shift()
        sendJson(res, 200, task
          ? { task: { id: task.id, kind: task.kind || (task.stream ? "chat-stream" : "chat"), model: task.model, payload: task.payload }, ack: body.ack ?? true }
          : { task: null })
        return
      }
      if (req.method === "GET") {
        const task = taskQueue.shift()
        sendJson(res, 200, task ? { task: { id: task.id, kind: task.kind || (task.stream ? "chat-stream" : "chat"), model: task.model, payload: task.payload } } : { task: null })
        return
      }
    }

    if (p === "/bridge/chunk" && req.method === "POST") {
      let raw = ""
      for await (const chunk of req) raw += chunk
      connected = true
      lastSeen = Date.now()
      let body
      try { body = JSON.parse(raw) } catch {
        sendJson(res, 400, err(400, "Invalid JSON"))
        return
      }
      if (!body?.id) {
        sendJson(res, 400, err(400, "Missing id"))
        return
      }
      streamChunk(body.id, body.data)
      sendJson(res, 200, { ok: true })
      return
    }

    if (p === "/bridge/result" && req.method === "POST") {
      let raw = ""
      for await (const chunk of req) raw += chunk
      connected = true
      lastSeen = Date.now()
      let body
      try { body = JSON.parse(raw) } catch {
        sendJson(res, 400, err(400, "Invalid JSON"))
        return
      }
      if (!body?.id) {
        sendJson(res, 400, err(400, "Missing id"))
        return
      }
      completeTask(body.id, body)
      sendJson(res, 200, { ok: true })
      return
    }

    // --- OpenAI 兼容接口 ---
    if (p === "/v1/models" && req.method === "GET") {
      sendJson(res, 200, {
        object: "list",
        data: options.allowedModels.map((id) => ({ id, object: "model", created: 0, owned_by: "xiaochengxu-bridge" })),
      })
      return
    }

    if (p === "/v1/chat/completions" && req.method === "POST") {
      let raw = ""
      for await (const chunk of req) raw += chunk
      let body
      try { body = JSON.parse(raw) } catch {
        sendJson(res, 400, err(400, "Invalid JSON body"))
        return
      }
      const model = body.model
      if (!model || !Array.isArray(body.messages)) {
        sendJson(res, 400, err(400, "Need `model` and `messages`"))
        return
      }
      if (!options.allowedModels.includes(model)) {
        sendJson(res, 403, err(403, `Model ${model} is not in the growth-plan free list (${options.allowedModels.join(", ")})`, "MODEL_NOT_ALLOWED"))
        return
      }
      const tokens = estimateInputTokens(body)
      if (tokens > options.maxInputTokens) {
        sendJson(res, 413, err(413, `Input too large (~${tokens} estimated tokens, limit ${options.maxInputTokens}). Compress history to stay under the 50k-token risk threshold.`, "INPUT_TOO_LARGE"))
        return
      }
      if (!connected || Date.now() - lastSeen > CONNECTED_FRESH_MS) {
        sendJson(res, 503, err(503, "Mini Program bridge is not connected. Open WeChat DevTools and run the xiaochengxu-bridge miniprogram.", "BRIDGE_OFFLINE"))
        return
      }

      const rawModel = typeof body.model === "string" ? body.model : model
      const task = makeTask(body, model, rawModel)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        failTask(task.id, 504, "Mini Program did not return a result before timeout.", "BRIDGE_TIMEOUT")
      }, options.requestTimeoutMs)

      task.timer = timer
      task.res = res
      task.closed = false
      task.headersSent = false
      task.doneSent = false
      task.usage = null
      pending.set(task.id, task)
      taskQueue.push(task)
      req.on("close", () => {
        if (!res.writableEnded) {
          settled = true
          failTask(task.id, 499, "Client closed", "CLIENT_CLOSED")
        }
      })
      return
    }

    sendJson(res, 404, err(404, `Unknown path ${p}`))
  })

  return { server, options, pending, taskQueue, completeTask, streamChunk, requestUsage, getConnected: () => connected && Date.now() - lastSeen <= CONNECTED_FRESH_MS }
}
