// 常量与模型目录：xiaochengxu-bridge 的唯一事实来源。
export const PROVIDER_ID = "xiaochengxu"
export const PROVIDER_NAME = "Xiaochengxu Bridge"
export const PLUGIN_VERSION = "0.1.5"
export const SERVICE = "xiaochengxu-bridge"

/** 本地桥接服务端口（小程序轮询这个端口）。 */
export const DEFAULT_PORT = 17890
/** 微信开发者工具自动化端口。 */
export const DEFAULT_IDE_PORT = 9420

export const CHAT_NPM = "@ai-sdk/openai-compatible"

/** 成长计划三期（2027-01-01 ~ 2027-06-30）免费文本模型。 */
export const ALLOWED_MODELS = ["hy4-flash", "hy4", "deepseek-v4.1-flash-1214"]

/**
 * 输入预算：
 *  - 二期成长计划（2026-07-01 ~ 2026-12-31）文档未写 50k 单次输入限制，模型窗口 1M；
 *  - 三期（2027-01-01 起）官方写明「生文模型单次输入不能超过 50k」。
 * 默认按二期给 128k 声明上下文、120k 作为本地硬上限（留余量给 token 估算误差）。
 * 需要更保守（如三期）可用环境变量 XIAOCHENGXU_MAX_INPUT_TOKENS 调小。
 */
export const DECLARED_CONTEXT = 128000
export const DEFAULT_MAX_INPUT_TOKENS = 120000

/** 一次请求最长等待小程序回传的时间。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 180000

/** 小程序超过这么久没有轮询，就认为断开了。 */
export const CONNECTED_FRESH_MS = 30000

/**
 * 模型目录。
 *  - context 声明为 128000：二期成长计划文档未写 50k 限制（模型窗口 1M），
 *    按 128k 声明让客户端在接近上限时压缩上下文；三期用户可调小。
 *  - output 取官方/旧插件记录值，保守声明 16384。
 */
export const MODEL_CATALOG = {
  "hy4-flash": {
    name: "Hunyuan 4 Flash",
    context: DECLARED_CONTEXT,
    output: 16384,
    image: true,
    reasoning: true,
  },
  "hy4": {
    name: "Hunyuan 4",
    context: DECLARED_CONTEXT,
    output: 16384,
    image: true,
    reasoning: true,
  },
  "deepseek-v4.1-flash-1214": {
    name: "DeepSeek V4.1 Flash 1214",
    context: DECLARED_CONTEXT,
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
