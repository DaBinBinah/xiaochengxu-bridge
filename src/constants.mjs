// 常量与模型目录：xiaochengxu-bridge 的唯一事实来源。
export const PROVIDER_ID = "xiaochengxu"
export const PROVIDER_NAME = "Xiaochengxu Bridge"
export const PLUGIN_VERSION = "0.1.4"
export const SERVICE = "xiaochengxu-bridge"

/** 本地桥接服务端口（小程序轮询这个端口）。 */
export const DEFAULT_PORT = 17890
/** 微信开发者工具自动化端口。 */
export const DEFAULT_IDE_PORT = 9420

export const CHAT_NPM = "@ai-sdk/openai-compatible"

/** 成长计划三期（2027-01-01 ~ 2027-06-30）免费文本模型。 */
export const ALLOWED_MODELS = ["hy4-flash", "hy4", "deepseek-v4.1-flash-1214"]

/**
 * 免费额度单次输入不能超过 50k token（平台风控）。
 * 本地默认留 5k 余量，到 45000 就拒绝，避免触发风控。
 */
export const DEFAULT_MAX_INPUT_TOKENS = 45000

/** 一次请求最长等待小程序回传的时间。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 180000

/** 小程序超过这么久没有轮询，就认为断开了。 */
export const CONNECTED_FRESH_MS = 30000

/**
 * 模型目录。
 *  - context 声明为 50000：这是免费通道实际可用的输入预算（官方模型窗口 1M，
 *    但成长计划风控卡 50k 输入），让客户端提前压缩上下文。
 *  - output 取官方/旧插件记录值，保守声明 16384。
 */
export const MODEL_CATALOG = {
  "hy4-flash": {
    name: "Hunyuan 4 Flash",
    context: 50000,
    output: 16384,
    image: true,
    reasoning: true,
  },
  "hy4": {
    name: "Hunyuan 4",
    context: 50000,
    output: 16384,
    image: true,
    reasoning: true,
  },
  "deepseek-v4.1-flash-1214": {
    name: "DeepSeek V4.1 Flash 1214",
    context: 50000,
    output: 16384,
    image: true,
    reasoning: true,
  },
}

/** config 钩子里的静态模型形状（modalities 数组 + tool_call 下划线）。 */
export function staticModel(id) {
  const spec = MODEL_CATALOG[id]
  if (!spec) return null
  return {
    name: spec.name,
    limit: { context: spec.context, output: spec.output },
    reasoning: spec.reasoning,
    temperature: true,
    tool_call: true,
    attachment: spec.image,
    modalities: { input: spec.image ? ["text", "image"] : ["text"], output: ["text"] },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  }
}

/** provider.models 钩子里的 OpenCode Model 形状（capabilities.input 是对象）。 */
export function runtimeModel(id) {
  const spec = MODEL_CATALOG[id]
  if (!spec) return null
  const modes = (image) => ({ text: true, image, audio: false, video: false, pdf: false })
  return {
    id,
    providerID: PROVIDER_ID,
    name: spec.name,
    api: { id, url: `http://127.0.0.1:${DEFAULT_PORT}/v1`, npm: CHAT_NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: spec.context, output: spec.output },
    capabilities: {
      temperature: true,
      reasoning: spec.reasoning,
      attachment: spec.image,
      toolcall: true,
      input: modes(spec.image),
      output: modes(false),
      interleaved: false,
    },
    variants: {},
  }
}

export function isAllowedModel(id) {
  return ALLOWED_MODELS.includes(id)
}

/** 去掉客户端可能带上的 provider 前缀。 */
export function normalizeModel(raw) {
  if (typeof raw !== "string") return ""
  let model = raw.trim()
  const prefixes = [`${PROVIDER_ID}/`, `${PROVIDER_ID}-bridge/`, "cloudbase/", "cloudbase-plugin/", "meiyu/", "meiyu-ai/"]
  let changed = true
  let guard = 0
  while (changed && guard < 8) {
    changed = false
    guard += 1
    for (const prefix of prefixes) {
      if (model.startsWith(prefix)) {
        model = model.slice(prefix.length)
        changed = true
      }
    }
  }
  return model
}
