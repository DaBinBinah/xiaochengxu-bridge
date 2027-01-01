/**
 * xiaochengxu-bridge 云函数代理
 *
 * 关键：必须用 createNewInstance({ env, user: { event, context } }) 创建带
 * 小程序用户身份的实例，才能命中成长计划的免费额度；默认管理员实例不行。
 */
const cloud = require("wx-server-sdk");

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV, timeout: 60000 });

/** 从 SDK 的 rawResponses 里取出 assistant 的 tool_calls / reasoning。 */
function extractRaw(res) {
  const out = { toolCalls: null, reasoningContent: "", finishReason: "" };
  try {
    const list = Array.isArray(res.rawResponses) ? res.rawResponses : [];
    for (const item of list) {
      const choice = item && Array.isArray(item.choices) ? item.choices[0] : null;
      const msg = choice && choice.message ? choice.message : null;
      if (!msg) continue;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) out.toolCalls = msg.tool_calls;
      if (typeof msg.reasoning_content === "string") out.reasoningContent = msg.reasoning_content;
      if (typeof choice.finish_reason === "string") out.finishReason = choice.finish_reason;
    }
  } catch (e) {
    // ignore
  }
  return out;
}

exports.main = async (event, context) => {
  try {
    const payload = event && event.payload ? event.payload : {};
    const model = payload.model || "hy4-flash";
    const messages = Array.isArray(payload.messages) ? payload.messages : [];

    if (!messages.length) return { error: "empty messages", code: "INVALID_REQUEST" };

    const userCloud = cloud.createNewInstance({
      env: cloud.DYNAMIC_CURRENT_ENV,
      user: { event, context },
    });
    const aiModel = userCloud.ai().createModel("cloudbase");
    const res = await aiModel.generateText({
      model,
      messages,
      ...(typeof payload.temperature === "number" ? { temperature: payload.temperature } : {}),
      ...(typeof payload.top_p === "number" ? { top_p: payload.top_p } : {}),
      ...(typeof payload.max_tokens === "number" ? { max_tokens: payload.max_tokens } : {}),
      ...(Array.isArray(payload.tools) ? { tools: payload.tools } : {}),
      ...(payload.tool_choice != null ? { tool_choice: payload.tool_choice } : {}),
      ...(payload.thinking !== undefined ? { thinking: payload.thinking } : {}),
    });

    const raw = extractRaw(res);
    return {
      text: typeof res.text === "string" ? res.text : (res.content || ""),
      usage: res.usage || undefined,
      ...(raw.toolCalls ? { toolCalls: raw.toolCalls } : {}),
      ...(raw.reasoningContent ? { reasoningContent: raw.reasoningContent } : {}),
      ...(raw.finishReason ? { finishReason: raw.finishReason } : {}),
    };
  } catch (err) {
    return {
      error: err && (err.message || err.errMsg) ? (err.message || err.errMsg) : String(err),
      code: err && err.code ? err.code : "CLOUD_FUNCTION_ERROR",
    };
  }
};
