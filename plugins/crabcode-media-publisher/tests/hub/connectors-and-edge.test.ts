import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SecretsVault } from "../../packages/policy-gateway/src/vault.ts";
import type { AuthenticatedPrincipal } from "../../packages/policy-gateway/src/jwks-auth.ts";
import { MemoryHubStore } from "../../packages/hub-core/src/store.ts";
import { CrabPublishHubService } from "../../packages/hub-core/src/service.ts";
import { WeChatOfficialAdapter } from "../../packages/connectors/src/wechat.ts";
import { WeiboOfficialAdapter } from "../../packages/connectors/src/weibo.ts";

const EDITOR: AuthenticatedPrincipal = {
  userId: "user-editor",
  tenantId: "tenant-1",
  email: "editor@example.com",
  role: "member",
  clientId: "wrokcode",
  scopes: new Set(["media_publish:read", "media_publish:write", "media_publish:approve"]),
  jti: "jti-editor",
  authType: "web",
  audience: "https://acosmi.com/publish-hub/mcp",
};

const REVIEWER: AuthenticatedPrincipal = {
  ...EDITOR,
  userId: "user-reviewer",
  email: "reviewer@example.com",
  jti: "jti-reviewer",
};

const MASTER_KEY = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

describe("Connectors, Toutiao cross-format dedup, circuit breaker, unknown reconcile-first & Edge MV3", () => {
  test("WeChat official adapter probes capabilities and executes draft/reconcile over official endpoints", async () => {
    const calls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/cgi-bin/token")) {
        return new Response(JSON.stringify({ access_token: "wx-tok-123", expires_in: 7200 }), { status: 200 });
      }
      if (url.includes("/cgi-bin/draft/count")) {
        return new Response(JSON.stringify({ total_count: 3 }), { status: 200 });
      }
      if (url.includes("/cgi-bin/draft/add")) {
        return new Response(JSON.stringify({ media_id: "wx-draft-99" }), { status: 200 });
      }
      if (url.includes("/cgi-bin/draft/get")) {
        return new Response(JSON.stringify({ news_item: [{ title: "Hello WeChat" }] }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const store = new MemoryHubStore();
    const service = new CrabPublishHubService({
      store,
      vault: new SecretsVault(MASTER_KEY),
      fetchFn: mockFetch,
    });

    const { account, capabilities } = await service.connectAccount(EDITOR, {
      platform: "wechat",
      displayName: "WeChat Official",
      accountFingerprint: "gh_verified_1",
      transport: "official_api",
      credentials: { appId: "wx123", appSecret: "secret456" },
      probeNow: true,
    });
    expect(capabilities[0]?.capabilityStatus).toBe("verified");

    const { work } = await service.importWork(EDITOR, {
      title: "Hello WeChat",
      summary: "Summary",
      markdownBody: "WeChat official body content for verified draft creation.",
    });
    const { variant } = await service.prepareVariant(EDITOR, {
      workId: work.id,
      accountId: account.id,
      contentType: "wechat.article",
      operation: "save_draft",
    });
    const { batch, items } = await service.createBatch(EDITOR, {
      workId: work.id,
      targets: [{ variantId: variant.id, operation: "save_draft" }],
    });
    await service.requestApproval(EDITOR, batch.id);
    const { receipt } = await service.decideApproval(REVIEWER, {
      batchId: batch.id,
      expectedBindingHash: batch.bindingHash,
      decision: "approved",
    });

    const submitOut = await service.submitBatch(EDITOR, {
      batchId: batch.id,
      approvalId: receipt.id,
      expectedBindingHash: batch.bindingHash,
      idempotencyKey: "wx-idem-1",
    });
    const submitResults = (submitOut as { itemResults: Array<Record<string, unknown>> }).itemResults;
    expect(submitResults[0]?.["state"]).toBe("remote_draft");

    const reconciled = await service.reconcileItem(EDITOR, items[0]!.id);
    expect(reconciled.item.state).toBe("remote_draft");
    expect(calls.some((u) => u.includes("/cgi-bin/draft/add"))).toBe(true);
    expect(new WeChatOfficialAdapter().descriptor().contentTypes).toEqual(["wechat.article"]);
  });

  test("Weibo adapter separates weibo.status and compound weibo.long_article", () => {
    const adapter = new WeiboOfficialAdapter();
    expect(adapter.descriptor().contentTypes).toEqual(["weibo.status", "weibo.long_article"]);
    const baseIntent = {
      batchId: "b1",
      itemId: "i1",
      workId: "w1",
      revisionId: "r1",
      variantId: "v1",
      account: {
        accountId: "a1",
        tenantId: "t1",
        platform: "weibo" as const,
        displayName: "Weibo Main",
        accountFingerprint: "wb_1",
        transport: "official_mcp" as const,
      },
      operation: "publish_now" as const,
      title: "Long Article Title",
      summary: "Brief summary",
      markdownBody: "Long body content here.",
      htmlBody: "<p>Long body content here.</p>",
      declarations: {},
    };
    const statusCompiled = adapter.compile({ ...baseIntent, contentType: "weibo.status" });
    const longCompiled = adapter.compile({
      ...baseIntent,
      contentType: "weibo.long_article",
      wrapperText: "Read our new long article:",
    });
    expect(statusCompiled.fields["kind"]).toBe("status");
    expect(longCompiled.fields["kind"]).toBe("long_article");
    expect(longCompiled.fields["wrapperText"]).toBe("Read our new long article:");
  });

  test("Toutiao blocks cross-format semantic duplicates (>=0.72) and enforces Edge pairing + readback + circuit breaker + unknown reconcile-first", async () => {
    const store = new MemoryHubStore();
    const service = new CrabPublishHubService({
      store,
      vault: new SecretsVault(MASTER_KEY),
    });

    // Pair local Edge device
    const pair = await service.createEdgePairingCode(EDITOR, "MacBook Chrome Edge");
    const redeemed = await service.redeemEdgePairingCode({
      pairingCode: pair.pairingCode,
      deviceFingerprint: "chrome-mac-001",
      extensionVersion: "0.2.0",
      supportedPlatforms: ["toutiao"],
    });
    expect(redeemed.deviceId).toStartWith("edge-");

    const { account } = await service.connectAccount(EDITOR, {
      platform: "toutiao",
      displayName: "Toutiao Creator",
      accountFingerprint: "tt_creator_1",
      transport: "browser_edge",
      edgeDeviceId: redeemed.deviceId,
    });

    const sharedBody =
      "CrabPublish Hub coordinates multi-platform editorial publishing with cryptographic approvals and verified readback.";
    const { work } = await service.importWork(EDITOR, {
      title: "CrabPublish Architecture Deep Dive",
      markdownBody: sharedBody,
    });

    const articleVar = await service.prepareVariant(EDITOR, {
      workId: work.id,
      accountId: account.id,
      contentType: "toutiao.article",
      operation: "prepare_local",
    });
    expect(articleVar.variant.similarityWarnings.length).toBe(0);

    // Same text as toutiao.micro_post -> blocked by cross-format similarity >= 0.72
    const dupMicroVar = await service.prepareVariant(EDITOR, {
      workId: work.id,
      accountId: account.id,
      contentType: "toutiao.micro_post",
      wrapperText: sharedBody,
      operation: "prepare_local",
    });
    expect(dupMicroVar.variant.similarityWarnings.some((w) => w.blocked)).toBe(true);
    await expect(
      service.createBatch(EDITOR, {
        workId: work.id,
        targets: [{ variantId: dupMicroVar.variant.id, operation: "prepare_local" }],
      }),
    ).rejects.toThrow(/semantic deduplication/u);

    // Legitimate article prepare_local -> queues Edge job -> device claims & reports readback match
    const { batch, items } = await service.createBatch(EDITOR, {
      workId: work.id,
      targets: [{ variantId: articleVar.variant.id, operation: "prepare_local" }],
    });
    await service.requestApproval(EDITOR, batch.id);
    const { receipt } = await service.decideApproval(REVIEWER, {
      batchId: batch.id,
      expectedBindingHash: batch.bindingHash,
      decision: "approved",
    });
    await service.submitBatch(EDITOR, {
      batchId: batch.id,
      approvalId: receipt.id,
      expectedBindingHash: batch.bindingHash,
      idempotencyKey: "tt-edge-1",
    });

    const device = await service.authenticateEdgeDevice(redeemed.deviceToken);
    expect(device).not.toBeNull();
    const { jobs } = await service.claimEdgeJobs(device!);
    expect(jobs.length).toBe(1);

    // P1-2 regression: prepare_local MUST NEVER escalate to published even if Edge reports completed + URL
    await service.reportEdgeJobResult(device!, jobs[0]!.id, {
      status: "completed",
      readbackMatched: true,
      reasonCode: "LOCAL_FILL_READBACK_OK",
      remoteRef: { remoteUrl: "https://mp.toutiao.com/profile_v4/graphic/publish" },
    });
    const afterEdge = await service.getBatch(EDITOR, batch.id);
    expect(afterEdge.items[0]?.state).toBe("prepared_local");
    expect(afterEdge.batch.outcome).toBe("succeeded");

    // Unknown state must block blind retry until reconciled
    const item = items[0]!;
    item.state = "unknown";
    await store.updateBatchItem(item);
    await expect(service.retryItem(EDITOR, item.id)).rejects.toThrow(/reconcile before retrying/u);

    // Circuit breaker opens at 3 consecutive failures
    item.state = "failed";
    item.consecutiveFailures = 3;
    await store.updateBatchItem(item);
    await expect(service.retryItem(EDITOR, item.id)).rejects.toThrow(/circuit breaker/u);
  });

  test("MV3 Edge extension manifest strictly limits host_permissions and forbids cookies/all_urls/eval", () => {
    const extDir = resolve(import.meta.dir, "../../apps/edge-extension");
    const manifest = JSON.parse(readFileSync(resolve(extDir, "manifest.json"), "utf8")) as {
      manifest_version: number;
      permissions: string[];
      host_permissions: string[];
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.host_permissions).toEqual(["https://mp.toutiao.com/*", "https://acosmi.com/*"]);
    expect(manifest.permissions).not.toContain("cookies");
    expect(manifest.permissions).not.toContain("debugger");

    for (const file of ["background.js", "content-toutiao.js", "popup.js"]) {
      const src = readFileSync(resolve(extDir, file), "utf8");
      expect(src).not.toContain("eval(");
      expect(src).not.toContain("new Function");
      expect(src).not.toContain("document.cookie");
      expect(src).not.toContain("<all_urls>");
    }
  });
});
