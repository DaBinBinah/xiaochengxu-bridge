# xiaochengxu-bridge 项目介绍

> 把「微信小程序成长计划」的免费 AI 额度，接进 Magpie / OpenCode 的本地供应商插件。
>
> 非官方插件 · MIT 许可 · 当前版本 `0.1.4`

---

## 一句话

**xiaochengxu-bridge** 是一个 Magpie / OpenCode 供应商插件：它在你的电脑上起一个本地桥接服务，让微信开发者工具里运行的**你自己的小程序**以**真实小程序用户身份**调用 CloudBase 大模型，把成长计划的免费 Token 变成 Magpie 里可选的 `xiaochengxu/*` 模型。

---

## 它解决什么问题

腾讯云开发「小程序成长计划」给报名的小程序赠送免费 AI 额度（三期 10 亿 Token），但官方规则限定：

- 只允许**小程序基础库**、**小程序调用云函数/云托管**、**云开发控制台**三类来源使用；
- 直接用 API Key、Web SDK、第三方工具（Magpie、Cherry Studio、AI IDE 等）调接口，不消耗免费额度。

这个插件不绕过规则，而是把真实的小程序调用链搬进你的桌面：

- 小程序是真实运行的、扫码登录是你自己的、AppID 和环境是你自己的；
- 插件只是「本地桥接 + 引导工具」，把 Magpie 的请求转成小程序能处理的任务，再把结果转回标准 OpenAI 协议。

---

## 核心特性

| 特性 | 说明 |
| --- | --- |
| 🎯 即插即用 | `magpie plugin add xiaochengxu-bridge` 安装，Magpie 里登录一次即可 |
| 🔄 真流式 | 流式对话由小程序基础库 `wx.cloud.extend.AI.streamText` 直接调用，逐 token 经桥接转成标准 OpenAI SSE，首字延迟不等整段生成 |
| 🛠 工具调用 | 流式下 `tools` 转为 `streamText` 顶层参数（`autoExecute: false`），模型返回的 `tool_calls` 分片原样转发给客户端执行 |
| 💬 三个免费模型 | `hy4-flash`、`hy4`、`deepseek-v4.1-flash-1214` |
| 📊 Token 用量卡片 | 账号卡片显示「成长计划 Token」百分比与「已用 / 剩余 / 总量」（需部署云函数 `aiProxy`） |
| 🖥 图形化引导 | Magpie 插件页面里四步完成：检测开发者工具 → 填 AppID/环境 → 一键部署云函数 → 打开小程序 |
| 🛡 输入保护 | 本地按 token 粗估输入量，超 120000（二期默认）直接拒绝；三期可用 `XIAOCHENGXU_MAX_INPUT_TOKENS=45000` 调小 |
| 🧠 默认关思考 | 混元模型默认关闭深度思考，避免小 `max_tokens` 时输出空正文，也更快更省 |
| 📦 零运行时依赖 | 插件本体无 npm 依赖，安装快、体积小 |

---

## 整体架构

```
┌─────────────────────────────────────────────────────────────────────┐
│                           你的 Mac                                   │
│                                                                      │
│  ┌──────────────────┐   POST /v1/chat/completions (stream: true)     │
│  │ Magpie 网关       │ ───────────────────────────────┐              │
│  │ 任意 OpenAI 客户端 │   http://127.0.0.1:17890/v1    │              │
│  └──────────────────┘                                 ▼              │
│                                     ┌──────────────────────────────┐ │
│                                     │ 本地桥接服务（插件内置）       │ │
│                                     │ · /v1/chat/completions        │ │
│                                     │ · /bridge/poll /chunk /result │ │
│                                     │ · /guide/* 引导接口           │ │
│                                     │ · / 控制台页面                 │ │
│                                     └──────┬───────────────▲───────┘ │
│                    GET /bridge/poll 取任务  │               │ 逐块回传 │
│                    （每 600ms 轮询）        ▼               │ /chunk   │
│                          ┌────────────────────────────────────────┐ │
│                          │ 微信开发者工具（官方版，用户自己安装）    │ │
│                          │  · 运行插件附带的小程序模板              │ │
│                          │  · wx.cloud.extend.AI.streamText       │ │
│                          │    → CloudBase AI（流式对话）            │ │
│                          │  · wx.cloud.callFunction(aiProxy)       │ │
│                          │    → 用量查询（可选）                    │ │
│                          └───────────────┬────────────────────────┘ │
└──────────────────────────────────────────┼──────────────────────────┘
                                           ▼
                          ┌────────────────────────────────────────┐
                          │ 用户自己的云开发环境                    │
                          │  · 小程序基础库直连 CloudBase AI        │
                          │    （真实小程序用户身份，消耗免费额度）    │
                          │  · 云函数 aiProxy（仅用量查询，可选）     │
                          │    → DescribeEnvPostpayPackage         │
                          └────────────────────────────────────────┘
```

### 三条请求路径

| 请求 | 走哪条路 | 是否经过云函数 |
| --- | --- | --- |
| 流式聊天 `stream: true` | 小程序页面直接调 `wx.cloud.extend.AI.streamText` → `/bridge/chunk` 逐块回传 | ❌ 不经过 |
| 非流式聊天 `stream: false` | 返回 `400 STREAM_REQUIRED`（插件只支持流式） | — |
| 查询 Token 用量 | 小程序 → `wx.cloud.callFunction(aiProxy, action:"usage")` | ✅ 经过 |

---

## 组件说明

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| 插件入口 | `opencode.mjs` / `opencode2.mjs` | 只导出插件函数，兼容 Magpie、OpenCode 1.x 与 2.x |
| 插件装配 | `src/plugin.mjs` | 注册 provider、登录方式、`loader`、`usage`、`models` 钩子 |
| 本地桥接 | `src/bridge.mjs` | OpenAI 兼容入口、任务队列、SSE 改写、token 估算、输入保护 |
| 常量与模型目录 | `src/constants.mjs` | 三个免费模型、上下文/输出声明、provider 常量 |
| 开发者工具封装 | `src/devtools.mjs` | 调官方 CLI：登录检测、列环境、部署云函数、打开项目 |
| 引导接口 | `src/guide.mjs` | `/guide/status`、`/guide/config`、`/guide/envs`、`/guide/deploy`、`/guide/open`、`/guide/usage`；同时托管 `/` 控制台页面、`/health` |
| 状态存储 | `src/state.mjs` | 保存 AppID、环境 ID 等非敏感配置到 `~/.config/xiaochengxu-bridge/` |
| 小程序模板 | `miniprogram/` | 页面 `pages/bridge/bridge.js` 负责轮询、`streamText` 转发、用量查询转发 |
| 云函数 | `miniprogram/cloudfunctions/aiProxy/` | 只做用量查询（TC3 签名调 `DescribeEnvPostpayPackage`），**可选部署** |
| 加载引导页 | `page/index.html` + `page/boot.js` | Magpie 插件页面：探测本地服务 → 跳转控制台 |
| 控制台页面 | `ui/index.html` | 本地服务 `/` 提供的四步接入向导 |
| 测试 | `test/plugin.test.mjs` | 12 个单元测试，覆盖导出契约、模型、桥接、流式、工具调用、用量、云函数 |

---

## 安装与使用

### 安装

```bash
magpie plugin add xiaochengxu-bridge
magpie plugin login xiaochengxu
```

前置条件：

1. 本机已安装**微信开发者工具**（官方版，插件不捆绑、不代替它）；
2. 已用微信扫码登录开发者工具；
3. 有一个**已报名「小程序成长计划」**的小程序，知道它的 AppID 和报名时绑定的云开发环境 ID。

### 首次配置（控制台四步）

在 Magpie 里打开插件页面「Xiaochengxu Bridge 引导」→ 自动进入控制台：

1. **微信开发者工具**：自动检测是否安装、是否已登录；
2. **填 AppID 与云环境**：保存后写入小程序模板（也可「从开发者工具读取环境」）；
3. **部署云函数 aiProxy**（可选）：只用于查询 Token 用量，不需要用量卡片可以跳过；
4. **打开小程序项目**：拉起微信开发者工具加载模板，小程序自动连上桥接。

### 在客户端使用

- Provider：`xiaochengxu`
- 模型：
  - `xiaochengxu/hy4-flash`（混元轻量，推荐）
  - `xiaochengxu/hy4`（混元正式版）
  - `xiaochengxu/deepseek-v4.1-flash-1214`（DeepSeek）
- 只支持 `stream: true` 的流式请求。

---

## 模型与限制

| 模型 ID | 声明上下文 | 声明输出 | 图片 | 工具调用 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `xiaochengxu/hy4-flash` | 128000 | 16384 | ✅ | ✅ | 默认关思考 |
| `xiaochengxu/hy4` | 128000 | 16384 | ✅ | ✅ | 默认关思考 |
| `xiaochengxu/deepseek-v4.1-flash-1214` | 128000 | 16384 | ✅ | ✅ | — |

> 模型本身窗口是 1M。**二期**成长计划（2026-07-01 ~ 2026-12-31）文档没有写 50k 单次输入限制，插件默认把 `limit.context` 声明为 128000、本地硬上限 120000（留余量给 token 估算误差）；**三期**（2027-01-01 起）官方写明「生文模型单次输入不能超过 50k」，三期用户请用环境变量 `XIAOCHENGXU_MAX_INPUT_TOKENS=45000` 调小。

### 输入 token 估算规则

- CJK 字符 ≈ 1 token/字
- 其他字符 ≈ 0.25 token/字符
- 图片 `image_url` ≈ 1000 token/张
- `tools` / `tool_calls` JSON ≈ 0.3 token/字符

### 错误码

| 状态码 | 含义 |
| --- | --- |
| `400 STREAM_REQUIRED` | 非流式请求被拒绝，请带 `stream: true` |
| `403 MODEL_NOT_ALLOWED` | 模型不在三个免费模型内 |
| `413 INPUT_TOO_LARGE` | 输入超过 `max_input_tokens` |
| `503 BRIDGE_OFFLINE` | 小程序没在运行，桥接未连接 |
| `504 BRIDGE_TIMEOUT` | 小程序超时未回传结果 |

---

## 选项

| 选项 key | 默认 | 作用 |
| --- | --- | --- |
| `port` | `17890` | 本地桥接端口（小程序轮询这个端口） |
| `ide_port` | `9420` | 微信开发者工具自动化端口 |
| `max_input_tokens` | `120000` | 输入 token 粗估上限（二期默认）；三期可设 `45000` |

---

## 用量卡片（成长计划 Token）

部署云函数 `aiProxy` 后，Magpie 账号卡片会显示：

```
成长计划 Token 4% (已用 3572.9 万 / 剩余 9.64 亿 / 总量 10.00 亿)
```

- 数据来自云函数 `aiProxy` 用自身临时凭证做 TC3 签名调 `DescribeEnvPostpayPackage` 读取（只读、不消耗 Token）；
- 插件通过本地桥接向小程序要一次用量结果，缓存 20 秒；
- 用量为 0 或读取失败时只显示「小程序桥接」状态，不影响聊天。

> **不部署云函数也能聊天**：流式对话不经过云函数，用量卡片会降级为只显示「小程序桥接 已连接」。

---

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `503 BRIDGE_OFFLINE` | 小程序没在跑：打开微信开发者工具并运行小程序模板（引导页第 4 步），等状态显示「已连接」 |
| `413 INPUT_TOO_LARGE` | 输入超过 45000 估算 token：压缩历史或开新会话；可调 `max_input_tokens` |
| `403 MODEL_NOT_ALLOWED` | 不是成长计划免费模型；只支持上表三个 |
| `400 STREAM_REQUIRED` | 客户端没开流式：在请求里加 `stream: true` |
| 小程序页面显示未连接 | 确认开发者工具里打开的是模板项目，且 `app.js` 里 `bridgeUrl` 与插件 `port` 一致 |
| 登录失败「微信开发者工具还没有登录」 | 先打开微信开发者工具用微信扫码登录，再回 Magpie 点登录 |
| 云函数部署报 `Updating` | 云端正在更新，等十几秒重试（插件会自动重试一次） |
| 插件页面显示「此页面已停止工作」 | 0.1.4 已修复：控制台改由本地服务同源提供，引导页只负责探测和跳转 |

---

## 开发

```bash
npm run check   # 语法检查
npm test        # 单元测试（12 个用例，不联网）
```

### 目录结构

```
xiaochengxu-bridge/
├── opencode.mjs / opencode2.mjs   插件入口（只导出插件函数）
├── package.json                   npm 包与 magpie 元数据
├── README.md                      使用说明
├── PROJECT-INTRO.md               本文件（项目介绍）
├── LICENSE                        MIT
├── src/
│   ├── plugin.mjs                 插件装配：config / auth / provider
│   ├── bridge.mjs                 本地桥接：OpenAI 兼容入口、队列、SSE、token 估算
│   ├── constants.mjs              模型目录与常量
│   ├── devtools.mjs               微信开发者工具 CLI 封装
│   ├── guide.mjs                  引导接口 + 控制台页面托管
│   └── state.mjs                  非敏感配置持久化
├── miniprogram/
│   ├── app.js / app.json / project.config.json
│   ├── pages/bridge/              小程序桥接页（轮询、streamText、用量查询）
│   └── cloudfunctions/aiProxy/    云函数（只做用量查询）
├── page/                          Magpie 插件页面：加载引导页
├── ui/                            控制台页面（由本地服务 / 提供）
├── scripts/                       opencode2 兼容脚本
└── test/                          单元测试
```

### 本地调试

- 状态目录：`~/.config/xiaochengxu-bridge/`（`state.json` 保存 AppID/环境，`miniprogram/` 是模板副本）
- 桥接状态：`curl http://127.0.0.1:17890/bridge/status`
- 用量接口：`curl http://127.0.0.1:17890/guide/usage`
- 控制台：浏览器打开 `http://127.0.0.1:17890/`

---

## 设计原则与边界

- **只用自己的额度**：每个使用者只用自己的微信小程序 AppID、自己的云开发环境、自己的微信扫码登录态；插件不共享、不转售、不代理他人额度。
- **不捆绑微信开发者工具**：官方商业软件需用户自行安装，插件只调用官方 CLI。
- **不保存敏感凭据**：插件只持久化 AppID 与环境 ID，不保存 API Key、登录态或 Cookie。
- **只支持流式**：非流式分支已删除，保持链路单一、行为可预期。
- **云函数可选**：聊天不依赖云函数，云函数只为用量卡片服务。

---

## 版本

当前 `0.1.4`：

- `0.1.0` 首个版本：本地桥接 + 小程序模板 + 云函数 `aiProxy`，OpenAI 兼容流式/非流式
- `0.1.1` 账号卡片显示成长计划 Token 用量（已用 / 剩余 / 总量）
- `0.1.2` 真流式：小程序 `streamText` 直连，工具调用 `autoExecute: false`
- `0.1.3` 删除非流式聊天，云函数精简为只做用量查询
- `0.1.4` 修复引导页崩溃：控制台改由本地服务同源提供，新增 `/health`、`/health.svg`、`/icon.png`

## 相关链接

- GitHub：https://github.com/DaBinBinah/xiaochengxu-bridge
- npm：https://www.npmjs.com/package/xiaochengxu-bridge
- 官方文档：[小程序成长计划](https://docs.cloudbase.net/ai/ai-inspire-plan) · [使用指南](https://docs.cloudbase.net/ai/ai-inspire-plan-guide) · [调用来源治理公告](https://docs.cloudbase.net/ai/ai-inspire-plan-usage-governance)

## 许可证

[MIT](LICENSE)
