/**
 * xiaochengxu-bridge：Magpie / OpenCode 供应商插件。
 *
 * 插件自己起本地桥接服务（只监听 127.0.0.1），微信开发者工具里运行的
 * 「小程序模板」主动轮询桥接、以真实小程序用户身份调用云函数 aiProxy，
 * 消耗小程序成长计划的免费 AI 额度。
 *
 * 只导出插件函数：Magpie 会把模块里每个导出的函数都当成插件入口。
 */
import { readFileSync, existsSync, cpSync, mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createBridge } from "./bridge.mjs"
import {
  ALLOWED_MODELS, CHAT_NPM, DEFAULT_IDE_PORT, DEFAULT_MAX_INPUT_TOKENS, DEFAULT_PORT, PLUGIN_VERSION,
  PROVIDER_ID, PROVIDER_NAME, runtimeModel, staticModel,
} from "./constants.mjs"
import { attachGuideRoutes } from "./guide.mjs"
import { stateDir } from "./state.mjs"

const PKG_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/** 当前进程里最近一次创建的桥接实例（供 stop 测试钩子关闭）。 */
let currentBridge = null

/** 把随插件打包的小程序模板复制到可写目录（首次），返回该目录。 */
function ensureProject() {
  const target = join(stateDir(), "miniprogram")
  const bundled = join(PKG_DIR, "miniprogram")
  if (!existsSync(join(target, "app.js"))) {
    mkdirSync(stateDir(), { recursive: true })
    cpSync(bundled, target, { recursive: true })
  }
  return target
}

const MAX_MODEL_OUTPUT = 16384

/** 把 token 数格式化成 亿 / 万 / 整数，便于阅读。 */
function formatTokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return "0"
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)} 万`
  return String(Math.round(v))
}

export const WmpBridgePlugin = async (input = {}, options = {}) => {
  const magpie = input?.magpie
  const readOption = (key, fallback) => {
    try {
      const value = magpie?.option?.(PROVIDER_ID, key)
      if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") return value
    } catch {}
    return options?.[key] ?? fallback
  }
  const readPort = () => {
    const port = Number(readOption("port", DEFAULT_PORT))
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT
  }
  const readIdePort = () => {
    const port = Number(readOption("ide_port", DEFAULT_IDE_PORT))
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_IDE_PORT
  }
  /** 输入 token 粗估上限：优先插件选项 / 环境变量 XIAOCHENGXU_MAX_INPUT_TOKENS，否则默认 120000。 */
  const readMaxInputTokens = () => {
    const raw = readOption("max_input_tokens", undefined)
    const env = typeof process !== "undefined" ? process.env?.XIAOCHENGXU_MAX_INPUT_TOKENS : undefined
    const n = Number(raw ?? (env !== undefined ? env : NaN))
    return Number.isFinite(n) && n >= 1000 && n <= 1_000_000 ? Math.floor(n) : DEFAULT_MAX_INPUT_TOKENS
  }

  const projectDir = ensureProject()
  let bridge = null
  let bridgePort = null
  let started = null

  const ensureBridge = () => {
    const port = readPort()
    if (bridge && bridgePort === port && started) return started
    if (bridge) {
      try { bridge.server.close() } catch {}
      bridge = null
      started = null
    }
    bridge = createBridge({ port, maxInputTokens: readMaxInputTokens() })
    attachGuideRoutes(bridge.server, {
      projectDir,
      bridgePort: port,
      idePort: readIdePort(),
      version: PLUGIN_VERSION,
      models: ALLOWED_MODELS,
      getUsage: (env) => bridge.requestUsage(env),
    })
    bridgePort = port
    currentBridge = bridge
    started = new Promise((resolve, reject) => {
      bridge.server.once("error", reject)
      bridge.server.listen(port, "127.0.0.1", () => resolve(bridge))
    }).catch((err) => {
      // 端口已被另一个插件进程占用：复用那个进程的服务。
      if (err?.code === "EADDRINUSE") return bridge
      throw err
    })
    return started
  }

  // 插件加载即启动桥接（宿主可能不会马上调用 loader）
  ensureBridge().catch((err) => console.error(`[xiaochengxu-bridge] ${err?.message || err}`))
  if (process.versions?.bun || process.env.MAGPIE_PLUGIN_HOST) {
    process.stdin?.once("end", () => { try { bridge?.server?.close() } catch {} })
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER_ID] ?? {}
      const models = {}
      for (const id of ALLOWED_MODELS) models[id] = staticModel(id)
      cfg.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: CHAT_NPM,
        api: `http://127.0.0.1:${readPort()}/v1`,
        ...was,
        models: { ...models, ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: PROVIDER_ID,
      keysUrl: "https://tcb.cloud.tencent.com/dev?#/identity/token-management",
      options: [
        {
          key: "port",
          label: "本地桥接端口 / Local bridge port",
          description: "小程序轮询的本地端口，默认 17890。",
          default: DEFAULT_PORT,
        },
        {
          key: "ide_port",
          label: "微信开发者工具端口 / DevTools port",
          description: "微信开发者工具自动化端口，默认 9420。",
          default: DEFAULT_IDE_PORT,
        },
      ],
      methods: [
        {
          type: "oauth",
          label: "连接微信开发者工具小程序（免费额度）",
          labels: { zh: "连接微信开发者工具小程序（免费额度）", en: "Connect Mini Program in WeChat DevTools (free quota)" },
          async authorize() {
            return {
              url: "",
              method: "auto",
              instructions: "正在检查本机微信开发者工具…",
              callback: async (_code, ctx = {}) => {
                try {
                  await ensureBridge()
                  const status = await (await fetch(`http://127.0.0.1:${readPort()}/guide/status`, { signal: ctx?.signal ?? AbortSignal.timeout(5000) })).json()
                  if (!status.devtoolsInstalled) {
                    return { type: "failed", error: "没有找到微信开发者工具。请先安装官方微信开发者工具（https://developers.weixin.qq.com/miniprogram/dev/devtools/download.html）。" }
                  }
                  if (!status.login) {
                    return { type: "failed", error: "微信开发者工具还没有登录。请先打开开发者工具并用微信扫码登录，再回来点一次。" }
                  }
                  return {
                    type: "success",
                    refresh: "local-miniprogram",
                    access: "local-miniprogram",
                    expires: 0,
                    accountId: "微信开发者工具小程序",
                    metadata: { via: "wechat-devtools", idePort: readIdePort() },
                  }
                } catch (e) {
                  return { type: "failed", error: e?.message || String(e) }
                }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        const auth = await getAuth().catch(() => undefined)
        if (!auth) return {}
        await ensureBridge()
        const port = readPort()
        return {
          baseURL: `http://127.0.0.1:${port}/v1`,
          apiKey: "xiaochengxu-bridge",
          async fetch(_target, init = {}) {
            await ensureBridge()
            return fetch(`http://127.0.0.1:${readPort()}/v1/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: init?.body ?? "{}",
              signal: init?.signal,
            })
          },
        }
      },

      async usage(getAuth) {
        try {
          const auth = await getAuth().catch(() => undefined)
          if (!auth) return { error: "还没有登录", signIn: "kept", windows: [] }
          await ensureBridge()
          const port = readPort()
          const statusRes = await fetch(`http://127.0.0.1:${port}/bridge/status`, { signal: AbortSignal.timeout(3000) })
          const status = await statusRes.json()
          const bridgeWindow = {
            name: "小程序桥接",
            display: status.connected
              ? `已连接 · 队列 ${status.queue} · 等待 ${status.pending}`
              : "未连接 · 请打开微信开发者工具并运行小程序模板",
          }
          // 成长计划 Token 额度（已用 / 未用 / 总量）
          let quota = null
          if (status.connected) {
            try {
              // 经本地 HTTP 查询，这样无论桥接在哪个插件进程里都能拿到用量
              const usageRes = await fetch(`http://127.0.0.1:${port}/guide/usage`, { signal: AbortSignal.timeout(15000) })
              const usage = await usageRes.json()
              if (usage && !usage.error && Number.isFinite(Number(usage.total)) && Number(usage.total) > 0) {
                const total = Number(usage.total)
                const used = Math.max(0, Math.min(total, Number(usage.used) || 0))
                const left = Math.max(0, total - used)
                const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0
                quota = {
                  name: "成长计划 Token",
                  used: pct,
                  amount: used,
                  limit: total,
                  unit: "tokens",
                  display: `已用 ${formatTokens(used)} / 剩余 ${formatTokens(left)} / 总量 ${formatTokens(total)}`,
                }
              }
            } catch {}
          }
          return { windows: quota ? [quota, bridgeWindow] : [bridgeWindow] }
        } catch (e) {
          return { error: e?.message || "读取桥接状态失败", signIn: "kept", windows: [] }
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, ctx = {}) {
        const base = provider?.models ?? {}
        const auth = ctx?.auth ?? (typeof ctx === "function" ? await ctx().catch(() => undefined) : undefined)
        if (!auth) return base
        const out = { ...base }
        for (const id of ALLOWED_MODELS) {
          if (!out[id]) out[id] = runtimeModel(id)
        }
        return out
      },
    },
  }
}

// 测试用：只挂在插件函数上，不单独导出（Magpie 会把每个导出的函数当插件入口）。
WmpBridgePlugin.stop = () => {
  try { currentBridge?.server?.close() } catch {}
  currentBridge = null
}
