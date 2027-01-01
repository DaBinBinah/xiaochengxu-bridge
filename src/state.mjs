/**
 * xiaochengxu-bridge 状态存储：只保存用户自己的小程序 AppID / 云环境 / 端口等非敏感配置。
 * 不保存任何 API Key、登录态或 Cookie。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export function stateDir() {
  return process.env.XIAOCHENGXU_BRIDGE_HOME || join(homedir(), ".config", "xiaochengxu-bridge")
}

function statePath() {
  return join(stateDir(), "state.json")
}

export async function loadState() {
  try {
    const raw = await readFile(statePath(), "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export async function saveState(state) {
  try {
    await mkdir(stateDir(), { recursive: true })
    await writeFile(statePath(), JSON.stringify(state, null, 2) + "\n")
    return true
  } catch {
    return false
  }
}

export async function patchState(patch) {
  const current = await loadState()
  const next = { ...current, ...patch }
  await saveState(next)
  return next
}
