---
name: media-hub
description: Inspect CrabPublish Hub accounts, capabilities, pending approvals, or prepare a multi-platform publishing batch via crabpublish-hub MCP.
argument-hint: "[status | import <path> | batch <batchId> | reconcile <itemId>]"
---

# /media-hub

使用 `crabpublish-hub` MCP 工具协助用户管理多平台内容发布工作台（`https://acosmi.com/publish-hub/app`）：

1. 若未指定参数或参数为 `status`：
   - 调用 `publisher.accounts.list` 与 `publisher.capabilities.get`，清晰列出当前租户已登记账号、传输通道（`official_api` / `official_mcp` / `browser_edge`）及真实能力状态（`verified` / `unverified`）。
   - 提醒用户可通过 `https://acosmi.com/publish-hub/app` 进行双人审批和本机 Edge 扩展配对。
2. 若参数为 `import <path>`：
   - 读取指定的本地 Markdown 或 HTML 稿件，调用 `publisher.works.import` 生成不可变冻结 Revision，返回 `workId`、`revisionId` 与 `contentSha256`。
3. 若参数为 `batch <batchId>`：
   - 调用 `publisher.batches.get` 展示批次的 `phase`、`outcome`、`bindingHash`、每个目标子项的真实状态与远端证据。
4. 若参数为 `reconcile <itemId>`：
   - 调用 `publisher.items.reconcile` 执行远端对账后再回报真实状态，严禁在 `unknown` 状态下盲目调用 `publisher.items.retry`。
