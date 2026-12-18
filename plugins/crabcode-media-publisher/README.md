# CrabCode Media Publisher (CrabPublish Hub)

`crabcode-media-publisher` 是 CrabPublish Hub 多平台发布工作台、远端 Streamable HTTP MCP 服务、官方平台连接器与本机 Browser Edge 扩展的完整实现插件（`0.2.0`）。

## 架构与接入端点

- **远端 Streamable HTTP MCP**：`https://acosmi.com/publish-hub/mcp`（在 `.mcp.json` 中以 `crabpublish-hub` 声明，`type: "http"`，无静态认证头）。
- **RFC 9728 Protected Resource Metadata**：`https://acosmi.com/.well-known/oauth-protected-resource/publish-hub/mcp`。
- **白底在线工作台 UI**：`https://acosmi.com/publish-hub/app`（用于账号能力检查、双人分离审批与本机 Edge 扩展一次性配对）。
- **认证体系**：使用 Acosmi OAuth 2.1 + PKCE（RS256 JWKS 本地验签，强制绑定 `aud == https://acosmi.com/publish-hub/mcp`），细粒度作用域 `media_publish:read`、`media_publish:write`、`media_publish:approve`。

## 核心能力与安全边界

- **15 个高层业务 MCP 工具**（`publisher.*`）：覆盖账号列表/登记、能力快照查询、不可变稿件导入、变体预编译、批次创建/预检/申批/幂等提交/查询/取消，以及单条对账、重试与人工动作恢复。
- **双人分离审批与一次性回执**：默认禁止提交者自批；`publisher.batches.submit` 仅接受 `batchId`、`approvalId`、`expectedBindingHash` 与 `idempotencyKey`，严禁自由正文或 `confirmed=true` 绕过。
- **诚实能力边界（Fail-Closed）**：微信公众号官方 API（`wechat.article`）与微博官方 MCP/REST（`weibo.status` / `weibo.long_article`）在未完成 P0 真实账号探测前默认保持 `unverified` 阻断直发，绝不伪造成功。
- **今日头条本机 Browser Edge（`apps/edge-extension`）**：MV3 扩展严格限定 `host_permissions` 为 `https://mp.toutiao.com/*` 与 `https://acosmi.com/*`，零 `<all_urls>`、零 `cookies` 权限、零 `eval`；强制跨体裁语义相似度（`>= 0.72`）防重、填稿后 DOM 回读核验与验证码 `action_required` 暂停。
- **保留本地静态白底 UI 验收夹具**：`apps/publisher-app/` 仍完整保留离线确定性预览与 39 项 Playwright / axe-core / Nu HTML 回归套件。

## 本地运行与验证

```bash
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun run build
bun run build:hub
bun run test
bun run qa:nu
bun run test:browser
```

- 启动本地静态 UI 验收夹具：`bun run preview`（默认 `http://127.0.0.1:4173/app`）。
- 启动 Node 22 Hub 服务端：`bun run build:hub && node dist/hub-server.js`（需配置 `CRABPUBLISH_DATABASE_URL` 与 `CRABPUBLISH_SECRETS_MASTER_KEY`；部署资产位于 `deploy/`）。

设计与验收真源：[`docs/audit/2026-07-18-crabcode-media-publisher-多平台多内容类型分发调研与实施方案.md`](../../docs/audit/2026-07-18-crabcode-media-publisher-多平台多内容类型分发调研与实施方案.md) 与 [`docs/audit/2026-07-18-crabpublish-hub-ui-白底设计系统与验收方案.md`](../../docs/audit/2026-07-18-crabpublish-hub-ui-白底设计系统与验收方案.md)。
