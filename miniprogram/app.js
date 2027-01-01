App({
  globalData: {
    bridgeUrl: "http://127.0.0.1:17890",
    pollIntervalMs: 600,
    // 必须显式指定报名成长计划并部署 aiProxy 的云环境
    env: "qingziyishu-d3gn9lxl1fcffeca4",
    // 云函数名；部署后可与 cloudfunctions/aiProxy 对齐
    functionName: "aiProxy",
  },
  onLaunch() {
    if (!wx.cloud) {
      console.error("请使用 2.2.3 或以上的基础库以使用云能力");
      return;
    }
    wx.cloud.init({
      env: this.globalData.env,
      traceUser: true,
    });
  },
});
