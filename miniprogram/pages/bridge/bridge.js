const app = getApp();

Page({
  data: {
    bridgeUrl: app.globalData.bridgeUrl,
    running: false,
    connected: false,
    done: 0,
    failed: 0,
    lastModel: "",
    lastLog: "点击「启动监听」开始轮询本地服务",
  },

  onLoad() {
    this._timer = null;
    this._busy = false;
    this.start();
  },

  onUnload() {
    this.stop();
  },

  onHide() {
    // 页面切后台仍继续轮询，保证桌面端可用
  },

  toggle() {
    this.data.running ? this.stop() : this.start();
  },

  start() {
    if (this._timer) return;
    this.setData({ running: true, lastLog: "监听已启动..." });
    this._timer = setInterval(() => this.poll(), app.globalData.pollIntervalMs);
    this.poll();
  },

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this.setData({ running: false, connected: false, lastLog: "监听已暂停" });
  },

  poll() {
    if (this._busy) return;
    this._busy = true;
    wx.request({
      url: `${app.globalData.bridgeUrl}/bridge/poll`,
      method: "GET",
      timeout: 5000,
      success: (res) => {
        const task = res.data && res.data.task;
        if (!this.data.connected) this.setData({ connected: true });
        if (task) this.handleTask(task);
      },
      fail: () => {
        if (this.data.connected) this.setData({ connected: false, lastLog: "连不上本地服务，请检查桥接是否启动" });
      },
      complete: () => { this._busy = false; },
    });
  },

  handleTask(task) {
    if (task.kind === "usage") {
      wx.cloud.callFunction({
        name: app.globalData.functionName,
        data: task.payload,
        config: { env: app.globalData.env },
        success: (res) => {
          this.postResult(task.id, res.result || {});
        },
        fail: (err) => {
          this.postResult(task.id, { error: err.errMsg || String(err), code: "CALL_FUNCTION_FAILED" });
        },
      });
      return;
    }
    this.setData({ lastModel: task.model, lastLog: `处理 ${task.id} · ${task.model}` });
    if (task.kind === "chat-stream") {
      this.handleStream(task);
      return;
    }
    wx.cloud.callFunction({
      name: app.globalData.functionName,
      data: { action: "chat", payload: task.payload },
      // 环境 ID 显式传入，避免开发者工具默认选到别的环境
      config: { env: app.globalData.env },
      success: (res) => {
        const result = res.result || {};
        this.postResult(task.id, result);
        this.setData({ done: this.data.done + 1, lastLog: `完成 ${task.id}` });
      },
      fail: (err) => {
        this.postResult(task.id, { error: err.errMsg || String(err), code: "CALL_FUNCTION_FAILED" });
        this.setData({ failed: this.data.failed + 1, lastLog: `失败 ${task.id}: ${err.errMsg}` });
      },
    });
  },

  /** 真流式：小程序直接调用 wx.cloud.extend.AI.streamText，逐块把原始事件回传桥接。 */
  async handleStream(task) {
    const payload = task.payload || {};
    const started = Date.now();
    let chunkCount = 0;
    try {
      const model = wx.cloud.extend.AI.createModel("cloudbase");
      const data = {
        model: payload.model,
        messages: payload.messages,
        ...(typeof payload.temperature === "number" ? { temperature: payload.temperature } : {}),
        ...(typeof payload.top_p === "number" ? { top_p: payload.top_p } : {}),
        ...(typeof payload.max_tokens === "number" ? { max_tokens: payload.max_tokens } : {}),
        ...(Array.isArray(payload.tools) ? { tools: payload.tools } : {}),
        ...(payload.tool_choice != null ? { tool_choice: payload.tool_choice } : {}),
        ...(payload.thinking !== undefined ? { thinking: payload.thinking } : {}),
      };
      // 基础库 streamText 的 tools 是顶层参数（形状：{ list:[{name,description,parameters,fn}], autoExecute }），
      // 不是放在 data 里；传 autoExecute:false 让模型只返回 tool_calls，由客户端（Magpie）执行。
      const tools = Array.isArray(payload.tools) && payload.tools.length > 0
        ? {
            list: payload.tools.map((t) => {
              const fn = t && t.function ? t.function : {};
              return {
                name: fn.name,
                description: fn.description || "",
                parameters: fn.parameters || { type: "object", properties: {} },
                fn: async () => ({}),
              };
            }),
            autoExecute: false,
          }
        : undefined;
      const res = await model.streamText({ data, ...(tools ? { tools } : {}) });
      // 只用 eventStream 迭代原始事件（onEvent 回调在本机基础库会把每个事件触发两次）
      if (res && res.eventStream) {
        for await (const event of res.eventStream) {
          const d = event && event.data;
          if (typeof d === "string" && d.length > 0) {
            chunkCount += 1;
            this.postChunk(task.id, d);
          }
          if (d === "[DONE]") break;
        }
      }
      this.postChunk(task.id, "[DONE]");
      this.postResult(task.id, { ok: true });
      this.setData({ done: this.data.done + 1, lastLog: `完成 ${task.id}（流式 ${chunkCount} 块）` });
    } catch (err) {
      const msg = (err && (err.errMsg || err.message)) || String(err);
      this.postResult(task.id, { error: msg, code: "STREAM_FAILED" });
      this.setData({ failed: this.data.failed + 1, lastLog: `流式失败 ${task.id}: ${msg}` });
    }
  },

  postChunk(id, data) {
    wx.request({
      url: `${app.globalData.bridgeUrl}/bridge/chunk`,
      method: "POST",
      data: { id, data },
      timeout: 10000,
      fail: () => {},
    });
  },

  postResult(id, result) {
    wx.request({
      url: `${app.globalData.bridgeUrl}/bridge/result`,
      method: "POST",
      data: { id, ...result },
      timeout: 10000,
      fail: (err) => {
        this.setData({ lastLog: `回传失败: ${err.errMsg}` });
      },
    });
  },

  testCall() {
    const task = {
      id: `test_${Date.now()}`,
      model: "hy4-flash",
      payload: { model: "hy4-flash", messages: [{ role: "user", content: "回复 OK 两个字母即可" }] },
    };
    this.handleTask(task);
  },
});
