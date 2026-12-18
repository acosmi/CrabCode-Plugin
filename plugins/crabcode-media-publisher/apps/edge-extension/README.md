# CrabPublish Local Edge Extension (MV3)

本扩展运行在创作者本机 Chrome / Edge 浏览器中，用于将 CrabPublish Hub 已冻结审批的稿件填充到创作者已自行登录的平台编辑器（当前支持今日头条图文与微头条），并做回读核验。

## 安全边界

- **严格最小权限**：`host_permissions` 仅声明 `https://mp.toutiao.com/*` 与 `https://acosmi.com/*`，禁止 `<all_urls>`。
- **零 Cookie / 登录态上传**：不申请 `cookies` 权限，不读取或上传平台 Cookie、密码或短信码。
- **零远程代码与 `eval`**：仅运行随扩展打包的静态脚本，禁止任何动态代码执行。
- **人机边界**：遇到登录态失效、图形验证码或短信校验时立即回报 `action_required`；填充后校验 DOM 回读是否一致，并保留最终点击发布由创作者本机完成。

## 本地加载步骤

1. 在 Chrome / Edge 打开 `chrome://extensions/`，开启“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择本目录 `apps/edge-extension`。
3. 打开 `https://acosmi.com/publish-hub/app` 登录工作台，生成 5 分钟一次性配对码并粘贴到扩展弹窗完成配对。
