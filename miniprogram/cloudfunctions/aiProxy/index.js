/**
 * xiaochengxu-bridge 云函数（只负责查询成长计划 Token 用量）
 *
 * 聊天已经全部由小程序基础库 wx.cloud.extend.AI.streamText 直接完成，
 * 不再经过云函数。这里只用云函数自带的临时凭证（TC3 签名）调用
 * DescribeEnvPostpayPackage 读资源包余量，给 Magpie 账号卡片显示。
 */
const crypto = require("crypto");

/** 用云函数自身的临时凭证（TC3 签名）查询成长计划 AI 资源包用量。 */
async function readPlanUsage(env) {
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

exports.main = async (event) => {
  try {
    if (event && event.action === "usage") {
      return await readPlanUsage(event.env || process.env.TCB_ENV || "");
    }
    return { error: "aiProxy 现在只处理用量查询（action: usage）；聊天走小程序 streamText", code: "INVALID_REQUEST" };
  } catch (err) {
    return {
      error: err && (err.message || err.errMsg) ? (err.message || err.errMsg) : String(err),
      code: err && err.code ? err.code : "CLOUD_FUNCTION_ERROR",
    };
  }
};
