/**
 * 微信开发者工具 CLI 封装（只用官方 CLI，不读写任何登录态文件）。
 */
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync } from "node:fs"

const execFileAsync = promisify(execFile)

export const DEFAULT_DEVTOOLS_CLI = "/Applications/wechatwebdevtools.app/Contents/MacOS/cli"

export function devtoolsCliPath(override) {
  if (typeof override === "string" && override.trim() && existsSync(override.trim())) return override.trim()
  return DEFAULT_DEVTOOLS_CLI
}

export function devtoolsInstalled(override) {
  return existsSync(devtoolsCliPath(override))
}

async function runCli(args, { timeoutMs = 60000, cli } = {}) {
  const bin = devtoolsCliPath(cli)
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? ""),
      error: error?.code === "ENOENT"
        ? "没有找到微信开发者工具 CLI（请先安装官方微信开发者工具）"
        : String(error?.message ?? error),
    }
  }
}

export async function isLoggedIn(opts = {}) {
  const r = await runCli(["islogin", "--port", String(opts.port ?? 9420)], opts)
  const text = `${r.stdout}\n${r.stderr}`
  const match = text.match(/\{\s*"login"\s*:\s*(true|false)\s*\}/)
  if (match) return { login: match[1] === "true", raw: text }
  return { login: false, raw: text, error: r.ok ? undefined : r.error }
}

export async function listEnvs({ appid, port = 9420, cli } = {}) {
  const args = ["cloud", "env", "list", "--port", String(port)]
  if (appid) args.push("--appid", appid)
  const r = await runCli(args, { cli, timeoutMs: 60000 })
  const text = `${r.stdout}\n${r.stderr}`
  const envs = [...text.matchAll(/^\s*\*\s*([A-Za-z0-9_-]+)\s*$/gm)].map((m) => m[1])
  return { ok: r.ok && envs.length >= 0 && !/\[error\]/.test(text), envs, raw: text, error: r.ok ? undefined : r.error }
}

export async function deployFunction({ env, project, name = "aiProxy", port = 9420, cli, timeoutMs = 120000 }) {
  const args = [
    "cloud", "functions", "deploy",
    "--env", env,
    "--project", project,
    "--names", name,
    "--remote-npm-install",
    "--port", String(port),
  ]
  const r = await runCli(args, { cli, timeoutMs })
  const text = `${r.stdout}\n${r.stderr}`
  const ok = r.ok && !/✖\s*deploy cloudfunctions/.test(text) && /✔\s*deploy cloudfunctions/.test(text)
  return { ok, raw: text, error: ok ? undefined : (r.error ?? text.slice(-500)) }
}

export async function openProject({ project, port = 9420, cli, timeoutMs = 120000 }) {
  const args = ["auto", "--project", project, "--port", String(port), "--trust-project"]
  const r = await runCli(args, { cli, timeoutMs })
  const text = `${r.stdout}\n${r.stderr}`
  return { ok: r.ok && /✔\s*auto/.test(text), raw: text, error: r.ok ? undefined : r.error }
}

export async function functionInfo({ env, name = "aiProxy", project, port = 9420, cli }) {
  const args = ["cloud", "functions", "info", "--env", env, "--names", name, "--port", String(port)]
  if (project) args.push("--project", project)
  const r = await runCli(args, { cli, timeoutMs: 60000 })
  const text = `${r.stdout}\n${r.stderr}`
  return { ok: r.ok && /Active/.test(text), active: /Active/.test(text), raw: text, error: r.ok ? undefined : r.error }
}

/** 把用户配置写入小程序模板的 app.js / project.config.json。 */
export async function applyProjectConfig({ project, appid, env, port = 17890 }) {
  const { readFile, writeFile } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const cfgPath = join(project, "project.config.json")
  try {
    const cfg = JSON.parse(await readFile(cfgPath, "utf8"))
    if (appid) cfg.appid = appid
    await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n")
  } catch (e) {
    return { ok: false, error: `写入 project.config.json 失败：${e.message}` }
  }
  const appPath = join(project, "app.js")
  try {
    let src = await readFile(appPath, "utf8")
    src = src.replace(/bridgeUrl:\s*"[^"]*"/, `bridgeUrl: "http://127.0.0.1:${port}"`)
    if (env) src = src.replace(/env:\s*"[^"]*"/, `env: "${env}"`)
    await writeFile(appPath, src)
  } catch (e) {
    return { ok: false, error: `写入 app.js 失败：${e.message}` }
  }
  return { ok: true }
}
