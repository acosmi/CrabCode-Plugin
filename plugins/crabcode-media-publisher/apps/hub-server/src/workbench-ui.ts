function esc(v: string): string {
  return v
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

/**
 * Pure Apple-White Live Workbench UI served at `<basePath>/app`.
 * Security guarantees:
 * - Zero inline scripts or `on*=` attributes (strict CSP `script-src 'self'`).
 * - Zero `localStorage`, `sessionStorage`, or `document.cookie` access.
 * - All credentials/sessions live strictly in HttpOnly cookies or server-side vault.
 */
export function renderWorkbenchHtml(opts: {
  basePath: string;
  mcpResourceUrl: string;
  prmUrl: string;
}): string {
  const bp = esc(opts.basePath);
  const mcpUrl = esc(opts.mcpResourceUrl);
  const prmUrl = esc(opts.prmUrl);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="crabpublish-base-path" content="${bp}">
  <title>CrabPublish Hub — 多平台内容发布工作台</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #ffffff;
      --surface: #f5f5f7;
      --border: #e5e7eb;
      --ink: #111827;
      --muted: #4b5563;
      --accent: #0071e3;
      --accent-hover: #0062c4;
      --ok-bg: #ecfdf5;
      --ok-ink: #065f46;
      --warn-bg: #fffbeb;
      --warn-ink: #92400e;
      --err-bg: #fef2f2;
      --err-ink: #991b1b;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
      font-size: 15px;
      line-height: 1.6;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: rgba(255, 255, 255, 0.94);
      backdrop-filter: saturate(180%) blur(12px);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .brand { display: flex; align-items: baseline; gap: 10px; }
    .brand h1 { margin: 0; font-size: 18px; font-weight: 600; letter-spacing: -0.01em; }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 500;
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
    }
    .badge-ok { background: var(--ok-bg); color: var(--ok-ink); border-color: #a7f3d0; }
    .badge-warn { background: var(--warn-bg); color: var(--warn-ink); border-color: #fde68a; }
    .badge-err { background: var(--err-bg); color: var(--err-ink); border-color: #fecaca; }
    .actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: #ffffff;
      color: var(--ink);
      padding: 8px 14px;
      border-radius: 9px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #ffffff;
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn:hover { background: var(--surface); }
    .btn-primary:hover { color: #ffffff; }
    main {
      max-width: 1120px;
      margin: 0 auto;
      padding: 28px 24px 64px;
      display: grid;
      gap: 20px;
    }
    .card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px 22px;
    }
    .card-soft { background: var(--surface); }
    .card h2 { margin: 0 0 10px; font-size: 16px; font-weight: 600; }
    .muted { color: var(--muted); font-size: 13px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 18px; }
    .kv { display: grid; gap: 8px; font-size: 13px; }
    .kv code {
      background: var(--surface);
      padding: 2px 6px;
      border-radius: 6px;
      border: 1px solid var(--border);
      word-break: break-all;
      font-size: 12px;
    }
    form.stack { display: grid; gap: 10px; margin-top: 12px; }
    label { display: grid; gap: 4px; font-size: 13px; font-weight: 500; }
    input, textarea, select {
      width: 100%;
      padding: 9px 11px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #ffffff;
      color: var(--ink);
      font: inherit;
      font-size: 14px;
    }
    textarea { min-height: 92px; resize: vertical; }
    .list { display: grid; gap: 10px; margin-top: 12px; }
    .row {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      background: #ffffff;
      display: grid;
      gap: 6px;
    }
    .row-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .notice {
      padding: 12px 14px;
      border-radius: 10px;
      font-size: 13px;
      border: 1px solid var(--border);
      background: var(--surface);
    }
    .hidden { display: none; }
    pre.code-out {
      margin: 8px 0 0;
      padding: 12px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      overflow-x: auto;
      font-size: 12px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>CrabPublish Hub</h1>
      <span class="badge">v0.2.0 · Live</span>
      <span id="auth-status-badge" class="badge badge-warn">检查会话中…</span>
    </div>
    <div class="actions">
      <a id="btn-login" class="btn btn-primary" href="${bp}/auth/login">使用 Acosmi OAuth 登录</a>
      <button id="btn-refresh" class="btn hidden" type="button">刷新工作台</button>
      <button id="btn-logout" class="btn hidden" type="button">退出登录</button>
    </div>
  </header>

  <main>
    <section class="card card-soft">
      <h2>wrokCode / CrabCode 远端 MCP 接入端点</h2>
      <div class="kv">
        <div>Streamable HTTP MCP URL：<code>${mcpUrl}</code></div>
        <div>RFC 9728 Protected Resource Metadata：<code>${prmUrl}</code></div>
        <div class="muted">认证方式：Acosmi OAuth 2.1 + PKCE（RS256 JWKS 校验，scope 最小化：<code>media_publish:read</code> / <code>media_publish:write</code> / <code>media_publish:approve</code>）。官方未验真渠道默认 fail-closed，浏览器 Edge 通道仅在本机扩展信任域工作、零 Cookie 上传。</div>
      </div>
    </section>

    <section id="banner-msg" class="notice hidden" role="status"></section>

    <section id="signed-out-panel" class="card">
      <h2>登录以管理渠道账号、审批发布批次与配对本机 Edge 扩展</h2>
      <p class="muted">所有人工复核审批与外部平台发布动作均绑定不可伪造的 Acosmi 用户身份与一次性 JCS 绑定哈希回执；提交者与审批者默认分离。请先完成 Acosmi OAuth 登录。</p>
    </section>

    <div id="signed-in-panel" class="hidden" style="display:grid;gap:20px;">
      <div class="grid-2">
        <section class="card">
          <h2>1. 渠道账号与能力矩阵</h2>
          <p class="muted">账号凭据经服务端 AES-256-GCM 加密存库；未通过 P0 真实账号探测前，直发权限保持 <code>unverified</code> 阻断状态。</p>
          <div id="accounts-list" class="list"></div>
          <form id="form-connect-account" class="stack">
            <label>平台
              <select name="platform">
                <option value="wechat">微信公众号（官方 API）</option>
                <option value="weibo">微博（官方 MCP / API）</option>
                <option value="toutiao">今日头条（本机 Browser Edge）</option>
              </select>
            </label>
            <label>账号名称 <input name="displayName" required placeholder="例如：Acosmi 编辑部主号"></label>
            <label>账号指纹 <input name="accountFingerprint" required placeholder="例如：wx_gh_xxx 或 weibo_uid_xxx"></label>
            <label>通道类型
              <select name="transport">
                <option value="official_api">official_api</option>
                <option value="official_mcp">official_mcp</option>
                <option value="browser_edge">browser_edge</option>
              </select>
            </label>
            <button class="btn btn-primary" type="submit">登记账号（fail-closed）</button>
          </form>
        </section>

        <section class="card">
          <h2>2. 本机 Browser Edge 扩展配对</h2>
          <p class="muted">用于今日头条图文/微头条等本机浏览器填稿与回读核验。配对码 5 分钟单次有效；本机 Cookie 绝不上传云端。</p>
          <div class="actions" style="margin-top:10px;">
            <button id="btn-gen-pair" class="btn btn-primary" type="button">生成 5 分钟一次性配对码</button>
          </div>
          <pre id="pair-output" class="code-out hidden"></pre>
          <div id="edge-devices-list" class="list"></div>
        </section>
      </div>

      <div class="grid-2">
        <section class="card">
          <h2>3. 冻结稿件（Works &amp; Revisions）</h2>
          <div id="works-list" class="list"></div>
          <form id="form-import-work" class="stack">
            <label>稿件标题 <input name="title" required placeholder="输入稿件标题"></label>
            <label>导语 / 摘要 <input name="summary" placeholder="可选摘要"></label>
            <label>Markdown 正文 <textarea name="markdownBody" required placeholder="输入 Markdown 正文"></textarea></label>
            <button class="btn btn-primary" type="submit">导入并冻结为不可变 Revision</button>
          </form>
        </section>

        <section class="card">
          <h2>4. 发布批次与双人分离审批队列</h2>
          <p class="muted">审批回执强绑定 <code>bindingHash</code> 且单次消费；默认禁止请求者自批。</p>
          <div id="batches-list" class="list"></div>
        </section>
      </div>

      <section class="card">
        <h2>5. 防篡改审计哈希链（最近 20 条）</h2>
        <div id="audit-list" class="list"></div>
      </section>
    </div>
  </main>

  <script src="${bp}/app-client.js" defer></script>
</body>
</html>`;
}

export const WORKBENCH_CLIENT_JS = `(function () {
  "use strict";
  var meta = document.querySelector('meta[name="crabpublish-base-path"]');
  var basePath = meta ? meta.getAttribute("content") || "" : "";

  var badge = document.getElementById("auth-status-badge");
  var btnLogin = document.getElementById("btn-login");
  var btnLogout = document.getElementById("btn-logout");
  var btnRefresh = document.getElementById("btn-refresh");
  var signedOut = document.getElementById("signed-out-panel");
  var signedIn = document.getElementById("signed-in-panel");
  var banner = document.getElementById("banner-msg");

  function showBanner(text, isError) {
    banner.textContent = text;
    banner.className = "notice " + (isError ? "badge-err" : "badge-ok");
  }

  async function api(path, options) {
    var res = await fetch(basePath + path, Object.assign({
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "Accept": "application/json" }
    }, options || {}));
    var body = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      var err = new Error(body.message || body.error || ("HTTP " + res.status));
      err.status = res.status;
      err.body = body;
      throw err;
    }
    return body;
  }

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  async function loadDashboard() {
    try {
      var me = await api("/api/v1/me");
      badge.textContent = me.email ? (me.email + " (" + me.tenantId + ")") : me.userId;
      badge.className = "badge badge-ok";
      btnLogin.classList.add("hidden");
      btnLogout.classList.remove("hidden");
      btnRefresh.classList.remove("hidden");
      signedOut.classList.add("hidden");
      signedIn.classList.remove("hidden");
      signedIn.style.display = "grid";

      var results = await Promise.all([
        api("/api/v1/accounts"),
        api("/api/v1/works"),
        api("/api/v1/batches"),
        api("/api/v1/edge/devices"),
        api("/api/v1/audit")
      ]);
      renderAccounts(results[0].accounts || []);
      renderWorks(results[1].works || []);
      renderBatches(results[2].batches || []);
      renderEdgeDevices(results[3].devices || []);
      renderAudit(results[4].events || []);
    } catch (err) {
      if (err && err.status === 401) {
        badge.textContent = "未登录";
        badge.className = "badge badge-warn";
        btnLogin.classList.remove("hidden");
        btnLogout.classList.add("hidden");
        btnRefresh.classList.add("hidden");
        signedOut.classList.remove("hidden");
        signedIn.classList.add("hidden");
        signedIn.style.display = "none";
        return;
      }
      showBanner("加载工作台失败：" + (err && err.message ? err.message : String(err)), true);
    }
  }

  function renderAccounts(accounts) {
    var container = document.getElementById("accounts-list");
    clearEl(container);
    if (!accounts.length) {
      container.appendChild(el("div", "muted", "尚未登记任何渠道账号。"));
      return;
    }
    accounts.forEach(function (acc) {
      var row = el("div", "row");
      var head = el("div", "row-head");
      head.appendChild(el("strong", "", acc.displayName + " (" + acc.platform + ")"));
      var st = el("span", "badge " + (acc.status === "verified" ? "badge-ok" : "badge-warn"), acc.status);
      head.appendChild(st);
      row.appendChild(head);
      row.appendChild(el("div", "muted", "ID: " + acc.id + " · 通道: " + acc.transport + " · 指纹: " + acc.accountFingerprint));
      container.appendChild(row);
    });
  }

  function renderWorks(works) {
    var container = document.getElementById("works-list");
    clearEl(container);
    if (!works.length) {
      container.appendChild(el("div", "muted", "尚未导入任何冻结稿件。"));
      return;
    }
    works.forEach(function (w) {
      var row = el("div", "row");
      row.appendChild(el("strong", "", w.title));
      row.appendChild(el("div", "muted", "Work: " + w.id + " · Revision: " + (w.latestRevisionId || "-")));
      container.appendChild(row);
    });
  }

  function renderBatches(batches) {
    var container = document.getElementById("batches-list");
    clearEl(container);
    if (!batches.length) {
      container.appendChild(el("div", "muted", "暂无待审批或历史发布批次。"));
      return;
    }
    batches.forEach(function (b) {
      var row = el("div", "row");
      var head = el("div", "row-head");
      head.appendChild(el("strong", "", b.id));
      head.appendChild(el("span", "badge", b.phase + " / " + b.outcome));
      row.appendChild(head);
      row.appendChild(el("div", "muted", "bindingHash: " + String(b.bindingHash || "").slice(0, 20) + "… · 请求人: " + b.requestedBy));
      if (b.phase === "awaiting_approval") {
        var bar = el("div", "actions");
        var approveBtn = el("button", "btn btn-primary", "批准此批次");
        approveBtn.type = "button";
        approveBtn.addEventListener("click", function () { decideBatch(b, "approved"); });
        var rejectBtn = el("button", "btn", "驳回");
        rejectBtn.type = "button";
        rejectBtn.addEventListener("click", function () { decideBatch(b, "rejected"); });
        bar.appendChild(approveBtn);
        bar.appendChild(rejectBtn);
        row.appendChild(bar);
      }
      container.appendChild(row);
    });
  }

  async function decideBatch(batch, decision) {
    try {
      var res = await api("/api/v1/batches/" + encodeURIComponent(batch.id) + "/approvals", {
        method: "POST",
        body: JSON.stringify({
          expectedBindingHash: batch.bindingHash,
          decision: decision,
          note: "Workbench review decision: " + decision
        })
      });
      showBanner("审批回执已生成：" + res.receipt.id + "（" + decision + "）", false);
      await loadDashboard();
    } catch (err) {
      showBanner("审批失败：" + (err && err.message ? err.message : String(err)), true);
    }
  }

  function renderEdgeDevices(devices) {
    var container = document.getElementById("edge-devices-list");
    clearEl(container);
    if (!devices.length) {
      container.appendChild(el("div", "muted", "尚未配对本机 Browser Edge 扩展。"));
      return;
    }
    devices.forEach(function (d) {
      var row = el("div", "row");
      var head = el("div", "row-head");
      head.appendChild(el("strong", "", d.displayName));
      head.appendChild(el("span", "badge " + (d.status === "online" ? "badge-ok" : "badge-warn"), d.status));
      row.appendChild(head);
      row.appendChild(el("div", "muted", "Device: " + d.id + " · 扩展版本: " + d.extensionVersion));
      container.appendChild(row);
    });
  }

  function renderAudit(events) {
    var container = document.getElementById("audit-list");
    clearEl(container);
    if (!events.length) {
      container.appendChild(el("div", "muted", "暂无审计记录。"));
      return;
    }
    events.slice(0, 20).forEach(function (ev) {
      var row = el("div", "row");
      row.appendChild(el("strong", "", ev.action + " · " + ev.entityType + ":" + ev.entityId));
      row.appendChild(el("div", "muted", ev.createdAt + " · Actor: " + ev.actorUserId + " · SHA: " + String(ev.eventSha256 || "").slice(0, 16) + "…"));
      container.appendChild(row);
    });
  }

  document.getElementById("form-connect-account").addEventListener("submit", async function (e) {
    e.preventDefault();
    var fd = new FormData(e.target);
    try {
      await api("/api/v1/accounts", {
        method: "POST",
        body: JSON.stringify({
          platform: String(fd.get("platform") || "wechat"),
          displayName: String(fd.get("displayName") || ""),
          accountFingerprint: String(fd.get("accountFingerprint") || ""),
          transport: String(fd.get("transport") || "official_api")
        })
      });
      e.target.reset();
      showBanner("账号已登记（默认 unverified，待 P0 真实探针验证后解锁直发）。", false);
      await loadDashboard();
    } catch (err) {
      showBanner("登记账号失败：" + err.message, true);
    }
  });

  document.getElementById("form-import-work").addEventListener("submit", async function (e) {
    e.preventDefault();
    var fd = new FormData(e.target);
    try {
      var res = await api("/api/v1/works", {
        method: "POST",
        body: JSON.stringify({
          title: String(fd.get("title") || ""),
          summary: String(fd.get("summary") || ""),
          markdownBody: String(fd.get("markdownBody") || ""),
          sourceKind: "markdown_import"
        })
      });
      e.target.reset();
      showBanner("已冻结稿件：" + res.work.id + " / " + res.revision.id, false);
      await loadDashboard();
    } catch (err) {
      showBanner("导入稿件失败：" + err.message, true);
    }
  });

  document.getElementById("btn-gen-pair").addEventListener("click", async function () {
    try {
      var res = await api("/api/v1/edge/pair", {
        method: "POST",
        body: JSON.stringify({ displayName: "Local Edge Extension" })
      });
      var out = document.getElementById("pair-output");
      out.textContent = "一次性配对码（5 分钟有效）：\\n" + res.pairingCode + "\\n过期时间：" + res.expiresAt;
      out.classList.remove("hidden");
    } catch (err) {
      showBanner("生成配对码失败：" + err.message, true);
    }
  });

  btnLogout.addEventListener("click", async function () {
    try {
      await fetch(basePath + "/auth/logout", { method: "POST", credentials: "same-origin" });
    } finally {
      window.location.href = basePath + "/app";
    }
  });
  btnRefresh.addEventListener("click", loadDashboard);
  loadDashboard();
})();
`;
