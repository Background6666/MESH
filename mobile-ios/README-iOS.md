# MESH iPhone 远程 App

局域网浏览器入口和独立 iPhone App 都可使用手机项目界面。iPhone App 会在设备钥匙串保存远程配对。

---

## 局域网网页版

1. 在电脑端打开 AI Studio，点击顶部栏 **「📱 手机端」**，打开 **「开启局域网共享」**。
2. iPhone 和电脑连接同一个 Wi-Fi，用 **Safari** 打开弹窗里显示的地址（例如 `http://192.168.x.x:41843/mobile`）。
3. 输入电脑端显示的 **6 位动态配对码** 完成安全配对。
4. 在 Safari 底部点 **「分享」图标（↑）→「添加到主屏幕」**，桌面就会出现 AI Studio 图标，打开后为全屏独立窗口（支持底部 5 栏导航：项目 / 进度 / 发任务 / 定时 / 额度）。

> **安全说明**：局域网共享默认关闭；6 位配对码 5 分钟过期、单次有效、错 5 次自动锁定；电脑端关闭共享会立刻注销所有手机令牌。公网远程使用下面的 iPhone App 配对流程。

---

## iPhone App 安装包

用 macOS + Xcode 打包。界面随 App 一起安装，电脑地址来自扫码配对。

1. Windows 上可在 PowerShell 运行 `remote-relay/deploy-free.ps1`。脚本使用随机 Worker 名称，部署到 Cloudflare Workers，并生成随机部署凭据；首次使用需要在浏览器完成 Cloudflare 登录。脚本不购买付费套餐，不开放电脑入站端口。
2. 脚本会将 `MESH_REMOTE_RELAY_URL` 和 `MESH_REMOTE_RELAY_TOKEN` 保存到当前 Windows 用户环境。完全退出并重新打开 MESH 后，在桌面端「手机远程」生成配对码，用手机扫描并在电脑上批准。
3. 也可手动在 `remote-relay/` 部署 Cloudflare Worker：`npx wrangler deploy`，再用 `npx wrangler secret put MESH_REMOTE_RELAY_TOKEN` 设置随机部署凭据，并在 MESH 启动环境设置 `MESH_REMOTE_RELAY_URL` 与同一凭据。

中继只转发端到端加密数据，不能读取对话内容；桌面端撤销配对或配对码 10 分钟未使用时，会通知中继删除该房间，旧手机再连接会收到“配对已失效”并自动清除保存的配对信息。Free Workers 和 Durable Objects 当前有免费额度，超额或选择付费配置时才会计费；本脚本不会授权付费升级。
3. 从 `mobile-ios/` 运行 `npm ci`、`npm run build`、`npm run ios:init`、`npm run ios:sync`。`ios:sync` 会自动补上相机使用说明 `NSCameraUsageDescription`、推送回调和 Push Notifications 权限文件（`App.entitlements`）。在 Xcode 里只需选择签名团队，即可真机扫码。
4. 配置通知时，给桌面端设置 `MESH_APNS_KEY_FILE`、`MESH_APNS_KEY_ID`、`MESH_APNS_TEAM_ID` 和 `MESH_APNS_TOPIC`（即 App 的 Bundle ID `com.aistudio.mobile`）。TestFlight 与正式版使用 `MESH_APNS_PRODUCTION=1`。Apple 报告设备凭据已失效时，桌面端会自动丢弃该凭据，等手机重新注册。
5. 桌面端打开「手机端」，生成远程配对码。iPhone App 扫码，电脑端确认设备。进入「项目」页可以编辑名称、目标和项目说明。

本地连接验收可运行 `npm --prefix remote-relay ci` 和 `npm --prefix remote-relay test`。测试使用本机中继、模拟 APNs 服务、临时端口和临时数据库，覆盖配对码过期、撤销后旧手机被断开、断线补齐、重试只建一轮、编辑冲突和推送凭据失效。

手机端改动后，从仓库根目录运行 `node test/verify-mobile.mjs`。它在临时目录打包，并自动验证浏览器配对、发任务、审批、纠偏、加密中继和模拟苹果推送，全程不消耗云模型额度。全量门禁会先跑这一步，通过后再跑真实订阅模型。iPhone 签名安装、蜂窝网络配对和锁屏通知仍需真机验收。

## Xcode 打包参考

如果后续希望打包为原生 iOS App 安装或分发到 TestFlight，在 Mac 上进入本目录执行：

```bash
cd mobile-ios
npm ci
npm run build
npm run ios:init
npm run ios:sync
npm run ios:open
```

随后在 Xcode 中选择 Apple Developer 签名团队，连接 iPhone 真机运行，或通过 Archive 上传 TestFlight。
