---
name: 媒体发布工作台
short-description: 通过 CrabPublish Hub 远端 MCP 编排多平台稿件导入、变体校验、双人审批与合规分发。
description: Orchestrate multi-platform publishing workflows via the CrabPublish Hub Streamable HTTP MCP server (Acosmi OAuth 2.1), including frozen revision import, platform variant validation, separation-of-duties approval, fail-closed official connectors, and local Browser Edge coordination.
---

# CrabPublish Hub 多平台发布工作台

本技能通过 `crabpublish-hub` 远端 Streamable HTTP MCP 服务（`https://acosmi.com/publish-hub/mcp`）驱动多平台内容分发流程。

## 认证与前置检查

1. 首次调用任意 `publisher.*` 工具时，宿主（wrokCode / CrabCode）会通过 RFC 9728 Protected Resource Metadata 自动发起 Acosmi OAuth 2.1 + PKCE 浏览器显式授权（作用域：`media_publish:read`、`media_publish:write`、`media_publish:approve`）。
2. 严禁要求用户在对话中粘贴平台 Cookie、密码、短信验证码或原始 OAuth Token。
3. 每次执行发布任务前，必须先调用 `publisher.accounts.list` 和 `publisher.capabilities.get` 检查目标账号的实时能力快照状态：
   - `verified`：已通过真实账号探针，可执行 `supportedOperations` 内动作；
   - `unverified`：尚未完成 P0 真实账号探测，远端直发处于 fail-closed 阻断态，不得谎报可直发；
   - `browser_edge`（如今日头条图文/微头条）：需先在工作台 `https://acosmi.com/publish-hub/app` 生成 5 分钟一次性配对码并配对本机 MV3 Edge 扩展。

## 标准发布编排流程

1. **冻结稿件**：调用 `publisher.works.import` 导入 `crabcode-media-ops` 产出的定稿 HTML/Markdown 包，生成不可变 Revision 与规范 SHA-256 哈希。
2. **生成平台变体**：对每个目标账号与体裁调用 `publisher.variants.prepare`：
   - 微博必须明确区分普通微博（`weibo.status`）与长博文（`weibo.long_article`）；
   - 今日头条自动检查同账号跨体裁语义相似度（`toutiao.article` 与 `toutiao.micro_post` 相似度 `>= 0.72` 直接阻断，需改写独立短帖）。
3. **组建与预检批次**：调用 `publisher.batches.create` 生成绑定全部目标哈希的 `bindingHash`，再调用 `publisher.batches.prepare` 检查每个子项的校验结果与能力阻塞项。
4. **双人分离审批**：调用 `publisher.batches.request_approval` 将批次转入 `awaiting_approval`，并引导独立审批人打开 `https://acosmi.com/publish-hub/app` 核对 `bindingHash` 后签发一次性 `approvalId`（默认禁止提交者自批）。
5. **幂等提交**：仅当获得有效 `approvalId` 后，调用 `publisher.batches.submit`，严格只传 `batchId`、`approvalId`、`expectedBindingHash` 与 `idempotencyKey`（禁止传入自由正文或 `confirmed=true`）。
6. **状态对账与异常处置**：
   - `submitted`、`under_review`、`prepared_local` 均不等于 `published`，严禁把“已点击/已填稿/已提交”谎报为“已发布”；
   - 若出现 `unknown`（外部结果未明），必须先调用 `publisher.items.reconcile` 对账，禁止盲目重试；
   - 连续 3 次失败将触发熔断（`blocked`），必须修复根因并重建新批次；
   - 若遇到本地登录态过期或验证码（`action_required`），提示用户在自己浏览器中处理完成后再调用 `publisher.actions.resume`；
   - `publisher.batches.cancel` 仅取消尚未产生外部副作用的子项，绝不伪造已发布内容的“回滚”。
