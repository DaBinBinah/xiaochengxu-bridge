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


/** 用云函数自身的临时凭证（TC3 签名）查询成长计划 AI 资源包用量。 */
async function readPlanUsage(env) {
  const crypto = require("crypto");
  const secretId = process.env.TENCENTCLOUD_SECRETID;
  const secretKey = process.env.TENCENTCLOUD_SECRETKEY;
  const token = process.env.TENCENTCLOUD_SESSIONTOKEN;
  if (!secretId || !secretKey || !token) {
    return { error: "云函数没有临时凭证，无法查询用量", code: "NO_TEMP_CREDENTIAL" };
  }
  const host = "tcb.tencentcloudapi.com";
  const action = "DescribeEnvPostpayPackage";
  const version = "2018-06-08";
  const service = "tcb";
  const payload = JSON.stringify({ EnvId: env });
  const sha256 = (t) => crypto.createHash("sha256").update(t).digest("hex");
  const hmac = (k, t) => crypto.createHmac("sha256", k).update(t).digest();
  const now = Math.floor(Date.now() / 1000);
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const scope = `${date}/${service}/tc3_request`;
  const canonical = `POST\n/\n\ncontent-type:application/json\nhost:${host}\n\ncontent-type;host\n${sha256(payload)}`;
  const signingKey = hmac(hmac(hmac(`TC3${secretKey}`, date), service), "tc3_request");
  const signature = crypto.createHmac("sha256", signingKey).update(`TC3-HMAC-SHA256\n${now}\n${scope}\n${sha256(canonical)}`).digest("hex");
  const res = await fetch(`https://${host}/`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`,
      "x-tc-action": action,
      "x-tc-version": version,
      "x-tc-timestamp": String(now),
      "x-tc-token": token,
    },
    body: payload,
  });
  const body = await res.json().catch(() => ({}));
  const resp = body && body.Response ? body.Response : {};
  if (resp.Error) return { error: `${resp.Error.Code}: ${resp.Error.Message}` };
  const list = Array.isArray(resp.EnvPostpayPackageInfoList) ? resp.EnvPostpayPackageInfoList : [];
  const tokenPkg = list.find((p) => p.ResourceType === "TOKEN" && /inspire/i.test(String(p.PostpayPackageId || ""))) || list.find((p) => p.ResourceType === "TOKEN");
  if (!tokenPkg) return { error: "没有找到成长计划 Token 资源包" };
  let detail = [];
  try { detail = JSON.parse(tokenPkg.Detail || "[]"); } catch (e) { detail = []; }
  const metric = detail.find((d) => d.MetricName === "Token") || detail[0] || {};
  const total = Number(metric.TotalValue) || 0;
  const left = Number(metric.LeftValue) || 0;
  return {
    packageId: tokenPkg.PostpayPackageId,
    packageName: tokenPkg.PostpayPackageId,
    total,
    used: Math.max(0, total - left),
    left: Math.max(0, left),
    expireTime: tokenPkg.ExpireTime || "",
    status: tokenPkg.Status,
    updatedAt: Date.now(),
  };
}

exports.main = async (event, context) => {
  try {
    if (event && event.action === "usage") {
      return await readPlanUsage(event.env || process.env.TCB_ENV || "");
    }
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
