# crabcode-media-ops 0.4.6

> **本机执行配置状态（2026-09-12，三仓根因修复裁决 D-0(c)）**：本版本随包发布 `.mcp.json` 与只读 `bunfig.toml`（`[install] auto = "disable"`），`requiredMcpServers: ["mediaops"]`，宿主安装后以 `bun --no-install --no-env-file` 自动激活本机 stdio sidecar，冷启动零拉包。安装后需在插件设置里填写“本机编辑者 ID / 显示名”，宿主经 `user_config` 注入 `local-editorial` 低保证主体；未填写时宿主显示“需要配置”，写入工具仍以 `AUTHENTICATION_REQUIRED` 安全失败。

可审计的新媒体运营插件：参考材料防火墙、联网可信来源研究、独立原创风险复核、创作者风格管理、精排白底 HTML 交付、可信身份约束的审批，以及冻结发布包。

## 0.4.6 变更（离线零拉包加固 + QA 真实诊断 + 工具注解 + OAuth 边界收敛）

- **离线冷启动零拉包**：`.mcp.json`、`package.json` `scripts.start` 与验收脚本显式加 `--no-install`，并随包提供只读 `bunfig.toml`（`[install] auto = "disable"`）；`check:distribution` 使用隔离空 `BUN_INSTALL_CACHE_DIR` 实测 `initialize → tools/list → mediaops.capabilities → mediaops.doctor`（断言 0 拉包、0 非 JSON stdout、39 工具全量注解与 `DEPENDENCY_NOT_READY`）。
- **重度 QA 依赖真实探测与安全持久化路径**：`mediaops.doctor` 与 `delivery.verify` 统一校验 `@playwright/test@1.61.1`、`@axe-core/playwright@4.12.1`、`vnu-jar@26.7.15` 精确版本、`Java >= 17` 与捆绑 `Chromium 149.0.7827.55` 存在性及版本；支持从 `MEDIAOPS_QA_RUNTIME_DIR` 或持久化的 `${CRABCODE_PLUGIN_DATA}/qa-runtime`（严禁从临时回退目录加载，且校验非符号链接、属主与不可组/他写权限）加载，版本核对先于 `import` 与 `java -jar` 执行。
- **全部 39 工具补齐 MCP `annotations`**：按只读/写入、幂等性与外网访问边界精确声明 `readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`。
- **OAuth 角色与签发方边界收敛**：`mcp_oauth` 同样彻底拒绝 `*` / `mediaops:*` 通配角色，并新增可选 `MEDIAOPS_OAUTH_ALLOWED_ISSUERS` 签发方白名单。

## 0.4.5 变更（未批准草稿导出 + 出站安全单点 + 热点稳定 ID）

- **未批准草稿导出（新工具 `mediaops.delivery.export_draft`）**：任何阶段（intake / researched / drafted / reviewed）的任一 revision 都能导出可直接打开的 `article.html` 与 `article.md`，正文内带可见的“未批准草稿”提示。产物写入 `<data>/draft-exports/<exportId>/`，记录进独立的 `draft-exports` 集合，**不是** `delivery-candidates` 目录、**不是** `delivery-manifests` 集合——正式链的 `getLatestVerifiedDelivery` / `verifyDeliveryBytes` 只在候选目录内解析，所以草稿在结构上就看不见，而不是靠一个可以被翻转的开关挡住。响应固定 `releaseStatus=unapproved`、`qaLevel=none`，并如实列出 `governance`（research / originalityScan / editorialReview 各为 bound / stale / missing，profile 为其真实来源或 missing，verifiedDelivery 为 present / none）与仍然成立的 `blockers`。素材字节仍逐个校验，`rightsStatus=pending` 允许导出但会记入 `assetRightsPending`。`preview.create`、`readiness.inspect`、`approval.*`、`publish.package` 一行未改，语义零变化。
- **出站安全单点 `src/outbound.ts`**：SSRF 校验、地址钉连、重定向预算、字节与 MIME 上限、整体 deadline 现在只有一份实现，`research.capture` 与全部热点源（内置 HackerNews + 配置 json-feed）共用。此前热点源走全局 `fetch`，完全不做地址核验：一个被加进 `MEDIAOPS_FEED_HOST_ALLOWLIST` 却解析到内网地址的主机（或跳转到内网的响应）会被照常抓取。主机名 allowlist 是独立于此的另一道限制，保持不变。
- **热点信号稳定 ID 与时间字段**：信号 id 依次取 `idPath` 的值、条目 URL 的规范化哈希（`<源>:url:<16 位 sha256>`），都没有时才退化为 `<源>:index:<位置>` 并在 id 里说明它依赖位置——旧实现一律用数组下标，同一条新闻换个位置就换了身份。新增 `rawScore` / `scoreUnit` / `sourceRank` / `publishedAt` / `eventAt`；`publishedAt` 只接受能解析的字符串时间戳，取不到就是 `null`，绝不用 `capturedAt` 顶替。`mediaops.trends.search` 不再跨源按 `hotScore` 排序（HN points、博客 heat、阅读量不是同一个量），改为各源按自己的 `sourceRank` 轮转交错，响应带 `ordering: 'source-rank-interleave'`；`hotScore` 保留为 `rawScore ?? 0`。
- **热点排序可解释**：`mediaops.trends.search` 的 `ordering` 为 `explainable@1`，响应带 `rules`（五条中文规则）与 `maxAgeHours`（默认 72），每条信号带 `ranking { queryMatch, recency, ageHours, sourceRank, duplicateOf, reasons }`。重复事件判据复用 `trends.cluster` 的同一份 token/相似度实现与同一阈值，不写第二份。详见下文〈热点排序如何解释自己〉。
- **中文热点源「未配置」明说**：`region` / `authorization` 契约落地，`region:'cn'` 的条目缺授权依据即跳过并告警；`capabilities.chineseHotSources`、`doctor.sourceProbes` 与中文查询时的 trends 警告三处同时明说未配置。**不建抓取平台**：本服务仍不抓取没有官方 API 的平台。详见下文〈中文热点源〉。
- **工具数 38 → 39**，`SCHEMA_VERSION=2`、存储结构与审批状态机不变。

## 0.4.4 历史变更（本机执行配置恢复 + QA 等级不混用）

- **发布面恢复**：`.mcp.json` 直接执行入库的 `dist/server.js`（`bun --no-env-file`），`requiredMcpServers: ["mediaops"]`；服务为本机 stdio，不含任何远程端点。该配置随 `crabcode-html-video` 一起进入第一方本机允许表，其余 41 个连接器继续暂停。
- **身份注入**：`.mcp.json` 固定 `MEDIAOPS_IDENTITY_MODE=local-editorial` 与 `MEDIAOPS_TRUSTED_PRINCIPAL_ISSUER=crabcode-local-editorial`，主体 ID 与显示名来自宿主 `user_config`（两项都是 `required: true` —— 宿主在缺值时替换会抛错，且不会把声明里的 `default` 写进去）。授予的角色是除“第二真人门”以外的全部治理角色；`originality.review`、`editorial.review`、`approval.decide`、`profile.confirm` 仍保持 pending，不伪造多人治理。host-principal 仍是宿主未来的接线项。
- **业务失败不再伪装成功**：MCP 工具结果对 `error` / `blocked` 两种信封状态带 `isError: true`，宿主与模型看到的是失败，而不是“成功返回一段错误 JSON”。
- **QA 等级不混用**：`MEDIAOPS_QA_MODE=static` 的证据记为 `status: 'static'` / `mode: 'static'`，未跑的 Chromium/Nu 检查记为 `skipped` 而不是 `passed`；Media Gate 只接受 `mode='full'` 的证据放行审批，static 证据只支持本地草稿链路。
- **版本单一真源**：runtime/serverInfo 从 `package.json` 派生 `0.4.4`，manifest、marketplace、package、dist 与 CycloneDX SBOM 同步。

## 0.4.3 历史变更（MCP 紧急安全暂停，已由 0.4.4 恢复）

- **发布面 fail-closed**：该版本不发布 `.mcp.json`，`requiredMcpServers` 为空；安装或升级不会启动 mediaops sidecar，也不会由插件配置发起网络请求。
- **能力边界**：sidecar 源码与确定性测试继续保留，供本机验证和后续宿主 principal 合同验收；依赖 `mediaops.*` 的治理步骤必须以 `MCP_INACTIVE` / `GATE_NOT_EXECUTED` 停止，不能把手工替代写成已治理结果。

## 0.4.2 变更（分发验证硬化）

- **CI 分发门禁在 Linux 实跑**：media-ops job 运行于 Playwright 官方容器镜像，该镜像不含 `unzip`，导致 `setup-bun` 解包 bun 失败、其后 `check:distribution` 等步骤从未在 Linux 执行。现于 `setup-bun` 前补装 `unzip`，使整个 media-ops job（含 `check:distribution` 冷启动 smoke 与全套 QA）首次在 Linux 走通。
- **dist Linux 字节确定性确证**：经精确 CI 容器（digest 锁定）本地复现，`check:distribution` 重建的 `dist/server.js` 与入库产物字节一致，像素级黄金截图与全套测试（109 单测 + 全 QA）全绿；本版 `dist/server.js` 以 Linux 容器权威重建。
- **运行时功能与 0.4.1 等价**：仅 `VERSION` 串更新与 dist 平台权威重建，无工具/schema/存储变化（工具数 38，`SCHEMA_VERSION=2` 不变）。

## 0.4.1 历史变更（MCP 可用性修复，经 0.4.3 暂停后于 0.4.4 恢复）

- **生命周期声明**：manifest 增加 `requiredMcpServers: ["mediaops"]`，CrabCode ≥1.0.16 安装后自动激活本地 sidecar；用户显式 disable 始终优先。旧宿主上退化为 inactive，不崩溃。
- **自包含发行物**：`.mcp.json` 直接执行入库的 `dist/server.js`（`bun --no-env-file`），启动不再执行任何安装步骤，离线冷启动实测亚秒到 2 秒完成 initialize/tools/list。Playwright/axe/vnu 为交付 QA 的惰性可选依赖，缺失时基础 MCP 全量可用、`delivery.verify` full 模式返回 `DEPENDENCY_NOT_READY`（static 模式始终可用）。`bun run check:distribution` 校验发行物新鲜度并做清洁目录冷启动 smoke。
- **身份模式**：`mcp_oauth`（team-governed，多真人主体）之外新增 `MEDIAOPS_IDENTITY_MODE=local-editorial`——单一可信本地用户（`local_editorial` 低保证），确定性机器操作（`originality.scan`、`delivery.render`、`content.save` 的 `serviceImport:true` 机械 intake 导入）由 `mediaops-server:service`（`service_account`）执行；`originality.review`、`editorial.review`、`approval.decide`、`profile.confirm` 等第二真人门禁保持 pending，绝不伪造多人治理。env 配置角色出现 `*` 通配将被直接拒绝。
- **运行前预检**：`media-core/PRACTICE.md` 定义统一 preflight 与停止码（`MCP_INACTIVE`/`MCP_START_FAILED`/`MCP_TOOL_UNDISCOVERABLE`/`AUTHENTICATION_REQUIRED`/`ROLE_REQUIRED`/`DEPENDENCY_NOT_READY`/`GATE_NOT_EXECUTED`）；`mediaops.capabilities` 报告身份模式与停止码清单，`mediaops.doctor` 报告发行物、重依赖探测与逐工具阶段 readiness。报告中显示已完成的阶段必须附服务端权威 ID/哈希。
- **编排边界**：子代理只返回结构化数据，全部 `mediaops.*` 状态调用由主线程执行并由 validator 强制（agents 文档不得直接引用 mediaops 工具）。
- **文件稿导入链**：本地 Markdown 经 `content.save`(intake) → `reference.register` → `research.capture/complete` → drafted → `originality.scan(contentId)` 进入治理；扫描不接受文件路径。
- 存储 schema 不变（SQLite 结构与 `SCHEMA_VERSION=2` 均未动）；assurance 枚举为加法扩宽，0.4.0 回退对新身份模式记录 fail-closed，不会把未完成门禁显示为完成。

## 0.4 核心能力

- 第三方参考先分类角色、权利和允许用途；原文留在受保护集合，写作者只获得结构化研究包与不可复制清单。
- 首版只能是 `intake`，内容每次最多推进一级；`content.save` 不接受调用方自报的事实、原创、法律或“可发布”结论。
- `research.capture` 在每次请求和跳转前解析全部地址，只允许公网地址，并直接拨号已核验的数字地址，同时保留原 Host/SNI；页面响应形成带地址、字节和文本哈希的服务端快照。
- `research.complete` 不接受调用方直接填写 `sourceTier`、`isPrimary` 或 `originPublisher`。每个来源必须提交与快照片段绑定的 `assessment`，服务端据此推导来源等级，并按组织域、责任发布者、同页、相同快照和近似内容合并独立来源组。
- `editorial.review` 对标题、摘要、正文、引文元数据、图片 alt/图注和披露中的全部可见句子建立确定性 statement ledger；逐项分类为 `verified_fact`、`author_inference`、`opinion` 或 `non_claim`。事实/推论必须映射已核验主张并确认方向，推论还必须带显式标记；观点和非主张不得伪挂事实证据。
- 原创工具绑定最终正文与参考字节，结合多尺度字面、覆盖率、段落和结构风险；高重合不可人工覆盖，第三方样本必须独立复核语义与结构。
- 统一 ArticleDoc 同时生成精排白底 HTML 主产物、Markdown 备份和微信富文本档案；只允许冻结本地图片，不加载远程字体、脚本或跟踪图。
- `delivery.verify` 对确切 HTML 字节自动执行 Nu Html Checker、Playwright/Chromium、axe-core、多视口浅色/深色、文本间距、200% 字号及 A4/Letter 打印检查；报告、截图和 PDF 均以 SHA-256 绑定到 DeliveryManifest。自动检查之外仍要求独立视觉复核人确认可读性。
- 审批发生在交付物生成和验证之后，同时绑定 content、ArticleDoc、DeliveryManifest、HTML/Markdown/平台产物、QA 证据及素材字节哈希；package 只复制冻结候选，不重渲染。
- 工作流与审计记录使用 SQLite WAL 事务、`FULL` 同步、哈希链、实体 CAS 和短期租约；旧 JSONL 只有在整链验证通过后才会一次性导入，坏行、断链或尾部截断均 fail-closed。
- 随包生成 CycloneDX 1.5 `docs/legal/SBOM.cdx.json`；`bun run validate` 检查其与锁文件、直接依赖和安全固定版本同步。

## 技能与确定性工具

九个技能：`media-ops`、`media-topic-research`、`media-human-editor`、`wechat-original-opinion`、`media-originality-review`、`media-style-intake`、`media-style-manager`、`media-platform-adapter`、`media-publish-gate`。

0.4 的关键工具：

- `mediaops.reference.register/get_metadata`
- `mediaops.research.capture/complete/get`
- `mediaops.originality.scan/review`
- `mediaops.editorial.review`
- `mediaops.delivery.render/verify`
- `mediaops.delivery.export_draft`（未批准草稿导出；独立目录与集合，不进审批链）

`media-ops` 负责完整、多阶段或多平台编排；单篇公众号观点稿由 `wechat-original-opinion` 路由，但同样必须遵守参考隔离、联网研究、陈述覆盖和原创门禁。

## 标准状态与发布顺序

```text
reference.register
  → intake → WebSearch → research.capture → research.complete → researched
  → fresh-context 写作 → drafted → 人工编辑
  → originality.scan（必要时 originality.review）
  → editorial.review（全可见句 statement ledger + 四类 coverage）→ reviewed
  → delivery.render → 自动 QA + 独立视觉确认 → delivery.verify
  → readiness → approval.request/decide → publish.package
```

默认向用户呈现 `article.html`：单一 H1、语义化 H2–H4、明确标题/摘要/正文/来源/披露层级、响应式排版、打印样式、系统字体和所有基础表面 `#FFFFFF`。`article.md` 是同一 ArticleDoc 的可追溯备份；`wechat-richtext.html` 是复制到微信编辑器的渠道档案，不能替代 HTML 主交付。

这条链之外另有一条只读的旁路：`mediaops.delivery.export_draft` 让单人 / 本机模式在任何阶段拿到可打开的草稿文件。它与上面的顺序没有交点——产物与记录都在独立的 `draft-exports` 目录与集合里，固定标记 `releaseStatus=unapproved` / `qaLevel=none`，不产生交付候选、不进审批、不推动任何阶段，也不会被 `readiness.inspect` 或 `publish.package` 看见。需要“可以发的东西”时，走的仍然只有 `delivery.render` → `delivery.verify` → `readiness.inspect` → 审批 → `publish.package`。

任何改稿、研究/参考变化、素材换字节、模板/依赖变化或交付物篡改都会使相应门禁失效。pending、rejected、revoked、stale、坏存储或完整性失败均返回明确停止码。

## 可信身份与角色分离

所有写入或状态变更工具都拒绝把 `savedBy`、`completedBy`、`reviewedBy`、`approvedBy` 等调用参数当成身份。服务端会用可信上下文中的 `issuer:principalId` 覆盖这些字段，并按工具要求检查角色；没有可信 principal 时返回 `AUTHENTICATION_REQUIRED`，角色不足时返回 `AUTHORIZATION_DENIED`。只读工具仍可在匿名上下文中使用。

支持两种身份来源：

1. `mcp_oauth`：宿主在 MCP `authInfo` 中提供未过期的 subject、issuer，以及 scopes 或 roles。这是多用户部署的首选模式。
2. `host_principal`：受信宿主显式设置 `MEDIAOPS_IDENTITY_MODE=host-principal`、`MEDIAOPS_TRUSTED_PRINCIPAL_ID`、`MEDIAOPS_TRUSTED_PRINCIPAL_ISSUER` 和 `MEDIAOPS_TRUSTED_PRINCIPAL_ROLES`。这是宿主配置断言，不是插件自行完成的登录或强身份认证。

0.4.1 历史 `.mcp.json` 只配置数据目录，不伪造 principal；0.4.3 安全基线移除了该执行配置；0.4.4 以 `local-editorial` + 宿主 `user_config` 注入主体的形式恢复它——主体 ID 与显示名由用户在插件设置中填写，插件自身不做任何认证，缺少注入时变更操作仍以 `AUTHENTICATION_REQUIRED` 安全失败。host-principal 仍是宿主未来的接线项。请求人与批准人、作者与独立核查人等隔离比较的是可信 `issuer:principalId`；一个 host principal 即使拥有多个角色，也不能充当需要不同人的两端。正式多人审批应使用能为每位用户注入不同 subject 的 MCP OAuth 或等价宿主认证。

角色按职责最小授权：`author`、`reference_curator`、`researcher`、`fact_checker`、`originality_scanner`、`originality_reviewer`、`editorial_reviewer`、`renderer`、`delivery_reviewer`、`profile_editor`、`profile_approver`、`approval_requester`、`approver`、`publisher`。服务端识别 `<role>` 与 `mediaops:<role>`，并在所有身份模式（含 `mcp_oauth`、`host-principal`、`local-editorial`）下均拒绝 `*` 与 `mediaops:*` 通配角色；如需在 `mcp_oauth` 模式下进一步限制签发方，可配置逗号分隔的 `MEDIAOPS_OAUTH_ALLOWED_ISSUERS`。

## 来源与陈述台账输入

`mediaops.research.complete` 的每个来源都需要：

```json
{
  "sourceKey": "regulator-notice",
  "captureId": "服务端生成的 UUID",
  "title": "页面标题",
  "publisher": "责任发布者",
  "assessment": {
    "publisherType": "government",
    "sourceFunction": "original_record",
    "originRelationship": "original",
    "basisExcerpt": "能在 capture 快照中定位的发布者/文件性质依据",
    "classificationRationale": "说明为何该来源承担这一证据功能，至少二十个字符"
  }
}
```

等级与 `independenceGroup` 是输出，不是可自报输入。支持关系还会检查数字、增减方向、实体与动作是否与主张相容；同一组织、责任发布者或近似转载不会因换域名就自动变成独立证据。

一级/权威来源还要求可复验的发布者身份。政府、法院、学术站点只按内置机构域规则识别；其他确需信任的官方域由部署者用 `MEDIAOPS_TRUSTED_SOURCE_HOSTS` 配置逗号分隔的精确主机名或受限子域通配（如 `example.gov.cn`、`*.agency.example.cn`）。精确项不包含子域；通配项只匹配其子域、不匹配裸域，且不接受 `*.example.com` 这类过宽规则。输出保存实际命中的 `publisherIdentityRule`，配置型信任另保存规范化规则集的 SHA-256；错误或过宽配置会使研究保持 `action_required`。域名信任只证明部署者认可该主机，不证明页面内容本身正确，仍须快照、评估和独立证据。

`mediaops.research.complete` 成功后用公开只读工具 `mediaops.research.get(researchId)` 取回完整结构化研究包；写作者和核查者不得依赖进程内部 getter 或从日志猜测服务端生成的 `sourceId`。

`mediaops.editorial.review` 必须提交 `statementCoverage`。推荐先对当前 revision 提交完整 claims/法律/披露数据和空或不完整 coverage；工具以 `action_required` 返回服务端生成的 `statementLedgerHash`、`statements[]` 及每项 `statementId`。核查者为每项可见句选择一种分类：`verified_fact` 需映射状态为 `verified` 的 `claimIds` 并设置 `directionConfirmed: true`；`author_inference` 除此之外还必须提供正文中实际出现的 `inferenceMarker`；`opinion`/`non_claim` 必须保持空 `claimIds`，不得携带事实方向或推论标记。四类都要写具体 `rationale`。调用方不应复制内部哈希算法自行制造 ID；任何可见文本变化都会使 ledger 失效并需重新获取。

## 中文热点源

**本插件不随包附带任何中文热点源，也不抓取没有官方 API 的平台。** 安装后若未自行配置，`mediaops.trends.search` 返回的就只是全球来源的结果——这一点不留给用户推断：

- `mediaops.capabilities` 的 `chineseHotSources.configured` 为 `false`，`note` 写明「未配置：中文平台接入需有授权的来源、用户自备数据或研究代理（WebSearch/WebFetch）；本服务不抓取无官方 API 的平台。」
- `mediaops.doctor` 的 `sourceProbes` 中 `chinese-hot-sources` 状态为 `not-configured`（这是配置探针，**不算失败**——没有中文源是合法状态）。
- 查询词含中文时，`mediaops.trends.search` 的 warnings 直接给出「中文热点源未配置：结果只来自 …，不能代表中文平台热度」。

要接入中文来源，在 `<MEDIAOPS_DATA_DIR>/sources.config.json` 登记 `region: "cn"` 的 json-feed，并**必须**声明授权依据：

```json
{
  "id": "cn-newsroom-mirror",
  "type": "json-feed",
  "region": "cn",
  "url": "https://feeds.example.com/cn/newsroom.json",
  "itemsPath": "items",
  "idPath": "id",
  "titlePath": "title",
  "urlPath": "url",
  "scorePath": "hot",
  "scoreUnit": "hot",
  "publishedAtPath": "published_at",
  "authorization": {
    "basis": "self-hosted",
    "note": "本机构自建并自行运营的聚合服务，数据来自各来源的官方授权接口"
  }
}
```

`authorization.basis` 四选一：`official-api`（平台官方开放接口）、`self-hosted`（自建/自运营服务）、`user-provided`（用户自备数据）、`licensed`（已获授权的数据源）。缺失或取值非法时该条目被跳过并告警「中文来源必须声明授权依据（authorization.basis）」—— 写不出授权依据，就不该接。完整示例见 [`docs/sources.config.example.json`](sources.config.example.json)。

三重限制同时生效、缺一不可：`MEDIAOPS_FEED_HOST_ALLOWLIST` 主机名允许表、仅 HTTPS、以及出站层的逐跳地址核验（解析到非公网地址一律拒绝，允许表绕不过它）。

## 热点排序如何解释自己

`mediaops.trends.search` 的 `data.ordering` 为 `explainable@1`，`data.rules` 原样给出下面五步，每条信号带 `ranking`：

1. 各来源先按自己的 `sourceRank` 排好自己的结果；
2. 标题高度相似的信号归为同一事件，只有代表参与后续排序，其余成员紧跟代表并标 `duplicateOf`（判据与 `mediaops.trends.cluster` 是同一份实现、同一阈值）；
3. 给了 `query` 时按 `queryMatch`（标题命中查询词的比例）降序；
4. 再按时效分桶 `fresh`（`maxAgeHours` 之内，默认 72）→ `unknown`（来源未给发布时间）→ `aged`；
5. 仍并列时按源内名次轮转交错，来源顺序即请求或注册顺序。

`ranking.reasons` 是可直接展示给人看的中文短句（如「查询词命中 2/3」「发布于 5 小时前」「发布时间未知」「hackernews 源内第 2 名」）。**`capturedAt` 永远不会被当作发布时间**：来源没给就是 `recency: 'unknown'` / `ageHours: null`，不猜。

## 创作者风格与数据存储

`/media-style-collect --brand <brandId> --mode quick|full|incremental` 提供快速、完整、增量三种模式，并支持草稿、恢复、提交、冲突确认、版本历史和回滚。历史样本只以 referenceId、权利/允许用途和抽象特征进入表单/profile；原文不进入写作上下文。

运行时使用 `${CRABCODE_PLUGIN_DATA}`/`MEDIAOPS_DATA_DIR` 作为持久化根目录；工作流、审计和 profile 权威记录均位于 `mediaops.sqlite`。`profiles/<brandId>/versions/*.json` 与 `current.json` 是提交后原子物化的可移植派生副本，物化失败会告警但不会覆盖已提交的 SQLite 事实源；冻结交付物保留自身字节哈希。建议同时显式设置 `MEDIAOPS_ASSET_ROOT`；未设置数据目录时只使用临时目录并返回非持久化警告。

从 0.3/早期 0.4 候选版升级时，不要手工删除旧 JSONL：首次访问相应集合时会先完整验证旧哈希链并在事务中导入 SQLite。无哈希旧历史默认拒绝；只有已备份并人工接受“迁移前历史无法认证”时，才可为一次迁移临时设置精确值 `MEDIAOPS_ALLOW_UNVERIFIED_LEGACY_IMPORT=I_ACCEPT_UNVERIFIED_HISTORY`，导入完成立即取消。重建新链只证明导入后的字节连续性，不证明旧历史真实。详见 [`docs/0.4-migration.md`](docs/0.4-migration.md)。

## 自动 QA 与本地验收

已验证的运行组合为 Bun 1.3.11、Java 17+（CI 使用 Java 21）、`vnu-jar` 26.7.15、Playwright 1.61.1、其捆绑 Chromium 149.0.7827.55 与 axe-core 4.12.1。缺少 Java、浏览器或版本不匹配时，`delivery.verify` 明确失败并保留报告，不会降级成手工“通过”。

```bash
bun install --frozen-lockfile
./node_modules/.bin/playwright install chromium   # 锁定安装 Playwright 1.61.1 对应的 Chromium 149.0.7827.55（切勿运行未锁版本的 bunx playwright install）
bun run typecheck
bun run test          # 业务套件：MEDIAOPS_QA_MODE=static，不启 Chromium
bun run test:qa       # 完整 Nu/Playwright 集成测，单并发，timeout 180s
bun run build
bun run qa:release    # golden 夹具 + Playwright CLI workers=1
bun run validate
# 可选：bun run test:all  # test + test:qa + qa:release
```

宿主插件升级会切换插件缓存目录，如需在安装态跨版本持久化重度 QA 依赖（不随插件升级丢失），可在 `${CRABCODE_PLUGIN_DATA}/qa-runtime`（或显式指定的 `MEDIAOPS_QA_RUNTIME_DIR`，须由当前用户拥有且不可组/他写、非符号链接）中一次性安装锁定版本：

```bash
mkdir -p "${CRABCODE_PLUGIN_DATA}/qa-runtime" && chmod 700 "${CRABCODE_PLUGIN_DATA}/qa-runtime"
cd "${CRABCODE_PLUGIN_DATA}/qa-runtime"
bun add --exact @playwright/test@1.61.1 @axe-core/playwright@4.12.1 vnu-jar@26.7.15
bunx playwright@1.61.1 install chromium
```

| 脚本 | 行为 |
|------|------|
| `test` | 业务与门禁逻辑；`createReviewedContent` 默认只 render，需要 verified 的用例走 static 证据 |
| `test:qa` | `MEDIAOPS_QA_MODE=full` 的 1–2 个正向 delivery QA；勿多终端并行 |
| `qa:browser` / `qa:release` | 发布夹具与 golden 截图（darwin/linux 分目录） |

生产路径默认 `MEDIAOPS_QA_MODE` 未设置或为 `full` 时始终跑完整浏览器/Nu QA；仅测试可设 `static`（字节/CSP/H1，不启 Chromium）或 `off`（负例跳过自动 QA）。不要用无限加大 timeout 掩盖并发设计错误。

`bun run qa:release` 会重建固定夹具并与当前操作系统的零像素差 golden 截图比较；动态交付 QA 则为每份实际 HTML 生成 `qa/` 报告、八组视口/配色截图、压力测试截图和两种打印 PDF。安装到真实插件目录后，应在该安装目录运行 `bun run qa:installed`；脚本只认证自身安装根及其依赖，不能拿源码目录的成功冒充安装态成功。

## 平台与合规边界

插件记录 `platform-native`、`body-label`、`file-metadata` 三种实际 AI 披露方式。AI 辅助内容必须确认至少一种方式和确认人，但不把固定正文句子描述为所有平台唯一法定形式。参见 `references/ai-labeling-compliance.md`。

当前提供本地研究证据、写作编排、审校、渲染、自动 QA、可信身份约束的审批和人工发布包；不提供真实平台 API 发布、浏览器最终点击、自动评论、全网查重或平台原创声明保证。真实微信草稿/编辑器回归属于发布前渠道验收，不等于插件具备自动发布能力。

发布包采用可恢复两阶段提交。目录存在 `DO-NOT-PUBLISH.commit-pending` 时绝对不可发布；同一可信 principal 必须按 `action_required.retry` 原参数重试。成功响应的 `recoveryMode` 明确区分 `new`、`resumed`、`idempotent`。数据库已提交但标记清理失败时仍安全停止并可重试；审批/内容在提交前变化会把操作记为 `aborted`，保留或隔离带标记目录用于审计，必须创建新 revision/approval，不能复用。审批一旦绑定已提交 package 即为终态，不能撤销。

残余边界：

- 地址解析与连接已钉到同一核验公网 IP，并对每次跳转重做校验，关闭了实现内的 DNS validate/connect 重绑定窗口；它仍不能替代部署环境的出站代理、防火墙和审计策略。同时因直连公网 IP 不走环境变量代理（`HTTP_PROXY`/`HTTPS_PROXY`），在强制出站代理网络下 `research.capture` 与 `trends.search` 需改为在宿主研究代理侧采集或等待受控代理支持。
- 网络采集只接受受限大小的纯文本、HTML/XHTML 和 JSON，不采集一般 XML 或 PDF；PDF 证据必须走另行受控提取流程，在此之前保持 `action_required`。
- 组织域、责任发布者和近似内容聚类降低“换域名转载”伪独立风险，但隐蔽媒体集团关系或大幅改写的同源通稿仍需事实核查者判断。
- SQLite 解决同机多进程事务、CAS 和尾部竞态；数据库、profile 文件和冻结产物仍处于同一本地信任域。拥有完整文件系统改写权限的攻击者不受外部签名日志约束，强对抗场景仍应增加只追加远端审计或签名存证。
- Nu 与 axe 是自动规则检查，不是完整 WCAG 认证；认知可读性、内容正确性、真实平台清洗效果和最终发布决定仍需人工验收。

许可证为 Apache-2.0；分发依赖和设计参考见 `docs/legal/THIRD_PARTY_NOTICES.md`。
