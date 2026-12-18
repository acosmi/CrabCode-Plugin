import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { LocalJwksVerifier } from "../../packages/policy-gateway/src/jwks-auth.ts";
import { SecretsVault } from "../../packages/policy-gateway/src/vault.ts";
import { MemoryHubStore } from "../../packages/hub-core/src/store.ts";
import { CrabPublishHubService } from "../../packages/hub-core/src/service.ts";
import { buildHubConfigFromEnv } from "../../apps/hub-server/src/config.ts";
import { createHubHttpApp } from "../../apps/hub-server/src/app.ts";

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function createRsaSigner() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const kid = "acosmi-test-key-1";
  const jwks = {
    keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
  };

  function signJwt(claims: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}): string {
    const header = { alg: "RS256", typ: "JWT", kid, ...headerOverrides };
    const headSeg = b64url(JSON.stringify(header));
    const bodySeg = b64url(JSON.stringify(claims));
    const sig = cryptoSign("RSA-SHA256", Buffer.from(`${headSeg}.${bodySeg}`), privateKey);
    return `${headSeg}.${bodySeg}.${sig.toString("base64url")}`;
  }

  function signHs256(claims: Record<string, unknown>): string {
    const headSeg = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid }));
    const bodySeg = b64url(JSON.stringify(claims));
    const sig = createHmac("sha256", "forged-secret").update(`${headSeg}.${bodySeg}`).digest("base64url");
    return `${headSeg}.${bodySeg}.${sig}`;
  }

  return { jwks, signJwt, signHs256 };
}

async function startTestHub(allowSelfApprove = false) {
  const signer = createRsaSigner();
  const config = buildHubConfigFromEnv({
    CRABPUBLISH_PUBLIC_BASE_URL: "https://acosmi.com/publish-hub",
    CRABPUBLISH_ACOSMI_ISSUER: "https://acosmi.com",
    CRABPUBLISH_SECRETS_MASTER_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    CRABPUBLISH_ALLOW_SELF_APPROVE: allowSelfApprove ? "true" : "false",
  });
  const store = new MemoryHubStore();
  const vault = new SecretsVault(config.secretsMasterKey);
  const verifier = new LocalJwksVerifier({
    issuer: config.acosmiIssuer,
    expectedAudience: config.mcpResourceUrl,
    jwksUri: config.acosmiJwksUri,
    staticJwks: signer.jwks,
  });
  const service = new CrabPublishHubService({ store, vault, allowSelfApprove });
  const { server } = createHubHttpApp({ config, store, vault, verifier, service });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  function tokenFor(opts: {
    userId: string;
    tenantId: string;
    scope?: string;
    aud?: string;
    iss?: string;
    jti?: string;
    expOffsetSec?: number;
  }): string {
    const now = Math.floor(Date.now() / 1000);
    return signer.signJwt({
      iss: opts.iss ?? "https://acosmi.com",
      sub: "client-wrokcode",
      aud: opts.aud ?? "https://acosmi.com/publish-hub/mcp",
      exp: now + (opts.expOffsetSec ?? 3600),
      iat: now,
      jti: opts.jti ?? `jti-${Math.random().toString(36).slice(2)}`,
      user_id: opts.userId,
      tenant_id: opts.tenantId,
      email: `${opts.userId}@example.com`,
      role: "member",
      scope: opts.scope ?? "media_publish:read media_publish:write media_publish:approve",
      auth_type: "web",
    });
  }

  async function mcpCall(
    token: string | null,
    method: string,
    params?: Record<string, unknown>,
    id: number | undefined = 1,
  ) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const body: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) body["id"] = id;
    if (params !== undefined) body["params"] = params;
    const res = await fetch(`${baseUrl}/publish-hub/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  }

  return {
    baseUrl,
    signer,
    tokenFor,
    mcpCall,
    store,
    service,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("CrabPublish Hub HTTP, OAuth RS256 JWKS, PRM & MCP contract", () => {
  test("serves RFC 9728 PRM, health probes, and strict CSP workbench HTML", async () => {
    const hub = await startTestHub();
    try {
      const prmRes = await fetch(`${hub.baseUrl}/.well-known/oauth-protected-resource/publish-hub/mcp`);
      expect(prmRes.status).toBe(200);
      const prm = (await prmRes.json()) as Record<string, unknown>;
      expect(prm["resource"]).toBe("https://acosmi.com/publish-hub/mcp");
      expect(prm["authorization_servers"]).toEqual(["https://acosmi.com"]);
      expect(prm["scopes_supported"]).toEqual([
        "media_publish:read",
        "media_publish:write",
        "media_publish:approve",
      ]);

      const liveRes = await fetch(`${hub.baseUrl}/publish-hub/health/live`);
      expect(liveRes.status).toBe(200);
      const readyRes = await fetch(`${hub.baseUrl}/publish-hub/health/ready`);
      expect(readyRes.status).toBe(200);

      const appRes = await fetch(`${hub.baseUrl}/publish-hub/app`);
      expect(appRes.status).toBe(200);
      expect(appRes.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(appRes.headers.get("x-frame-options")).toBe("DENY");
      const html = await appRes.text();
      expect(html).toContain("CrabPublish Hub");
      expect(html).not.toContain("localStorage");
      expect(html).not.toContain("document.cookie");
    } finally {
      await hub.close();
    }
  });

  test("enforces RS256 JWKS, rejects missing token / HS256 / cross-aud / insufficient scope, and returns 405 on GET /mcp", async () => {
    const hub = await startTestHub();
    try {
      // Unauthenticated -> 401 + WWW-Authenticate
      const unauth = await hub.mcpCall(null, "initialize");
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("www-authenticate")).toContain(
        'resource_metadata="https://acosmi.com/.well-known/oauth-protected-resource/publish-hub/mcp"',
      );

      // Forged HS256 -> 401
      const now = Math.floor(Date.now() / 1000);
      const hsToken = hub.signer.signHs256({
        iss: "https://acosmi.com",
        aud: "https://acosmi.com/publish-hub/mcp",
        exp: now + 3600,
        jti: "hs-1",
        user_id: "u1",
        tenant_id: "t1",
        scope: "media_publish:read",
      });
      expect((await hub.mcpCall(hsToken, "initialize")).status).toBe(401);

      // Wrong audience (Acosmi core /api/v4 token) -> 401
      const wrongAud = hub.tokenFor({
        userId: "u1",
        tenantId: "t1",
        aud: "https://acosmi.com/api/v4",
      });
      expect((await hub.mcpCall(wrongAud, "initialize")).status).toBe(401);

      // Valid read-only token -> initialize & tools/list succeed, write tool fails with 403 insufficient_scope
      const readOnlyToken = hub.tokenFor({
        userId: "u1",
        tenantId: "t1",
        scope: "media_publish:read",
      });
      const initRes = await hub.mcpCall(readOnlyToken, "initialize", { protocolVersion: "2025-03-26" });
      expect(initRes.status).toBe(200);

      // Notification -> 202 empty
      const notifRes = await hub.mcpCall(readOnlyToken, "notifications/initialized", {}, undefined);
      expect(notifRes.status).toBe(202);

      // Authenticated GET /mcp -> 405 Allow: POST
      const getRes = await fetch(`${hub.baseUrl}/publish-hub/mcp`, {
        method: "GET",
        headers: { Authorization: `Bearer ${readOnlyToken}` },
      });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get("allow")).toBe("POST");

      // tools/list returns all 15 publisher.* tools with annotations
      const listRes = await hub.mcpCall(readOnlyToken, "tools/list");
      expect(listRes.status).toBe(200);
      const tools = ((listRes.body?.["result"] as Record<string, unknown>)["tools"] as Array<Record<string, unknown>>);
      expect(tools.length).toBe(15);
      expect(tools.every((t) => typeof t["name"] === "string" && t["name"].startsWith("publisher.") && Boolean(t["annotations"]))).toBe(true);

      // Write tool with read-only token -> 403 insufficient_scope
      const deniedWrite = await hub.mcpCall(readOnlyToken, "tools/call", {
        name: "publisher.works.import",
        arguments: { title: "Blocked", markdownBody: "Body" },
      });
      expect(deniedWrite.status).toBe(403);
      expect(deniedWrite.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    } finally {
      await hub.close();
    }
  });

  test("enforces tenant isolation, separation of duties, single-use approval, idempotency replay, and fail-closed unverified publish", async () => {
    const hub = await startTestHub(false);
    try {
      const editorToken = hub.tokenFor({ userId: "editor-1", tenantId: "tenant-a" });
      const reviewerToken = hub.tokenFor({ userId: "reviewer-2", tenantId: "tenant-a" });
      const otherTenantToken = hub.tokenFor({ userId: "attacker-9", tenantId: "tenant-b" });

      // 1. Connect WeChat account (unverified by default)
      const accRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.accounts.connect",
        arguments: {
          platform: "wechat",
          displayName: "Main Official",
          accountFingerprint: "wx_gh_main",
          transport: "official_api",
        },
      });
      const accContent = ((accRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      const accountId = (accContent["account"] as Record<string, unknown>)["id"] as string;
      expect(accountId).toStartWith("acc-");

      // 2. Import frozen work
      const workRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.works.import",
        arguments: {
          title: "Media Hub Architecture",
          summary: "Overview",
          markdownBody: "Paragraph one with enough body text for publishing validation.",
        },
      });
      const workData = ((workRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      const workId = (workData["work"] as Record<string, unknown>)["id"] as string;

      // 3. Prepare variant
      const varRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.variants.prepare",
        arguments: {
          workId,
          accountId,
          contentType: "wechat.article",
          operation: "save_draft",
        },
      });
      const varData = ((varRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      const variantId = (varData["variant"] as Record<string, unknown>)["id"] as string;

      // 4. Create batch + prepare + request approval
      const batchRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.create",
        arguments: { workId, targets: [{ variantId, operation: "save_draft" }] },
      });
      const batchData = ((batchRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      const batch = batchData["batch"] as Record<string, unknown>;
      const batchId = batch["id"] as string;
      const bindingHash = batch["bindingHash"] as string;

      await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.request_approval",
        arguments: { batchId, note: "Ready for review" },
      });

      // Cross-tenant access must return NOT_FOUND (never leak existence)
      const crossTenant = await hub.mcpCall(otherTenantToken, "tools/call", {
        name: "publisher.batches.get",
        arguments: { batchId },
      });
      expect((crossTenant.body?.["result"] as Record<string, unknown>)["isError"]).toBe(true);

      // Separation of duties: editor cannot self-approve
      const selfApproveRes = await fetch(`${hub.baseUrl}/publish-hub/api/v1/batches/${batchId}/approvals`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${editorToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedBindingHash: bindingHash, decision: "approved" }),
      });
      expect(selfApproveRes.status).toBe(403);

      // Distinct reviewer approves -> receives single-use approvalId
      const approveRes = await fetch(`${hub.baseUrl}/publish-hub/api/v1/batches/${batchId}/approvals`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${reviewerToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expectedBindingHash: bindingHash, decision: "approved" }),
      });
      expect(approveRes.status).toBe(201);
      const approvePayload = (await approveRes.json()) as { receipt: { id: string } };
      const approvalId = approvePayload.receipt.id;

      // Submit rejects confirmed=true bypass parameter
      const forbiddenSubmit = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.submit",
        arguments: {
          batchId,
          approvalId,
          expectedBindingHash: bindingHash,
          idempotencyKey: "idem-forbidden",
          confirmed: true,
        },
      });
      expect((forbiddenSubmit.body?.["result"] as Record<string, unknown>)["isError"]).toBe(true);

      // Submit executes fail-closed because WeChat account is unverified
      const submitRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.submit",
        arguments: {
          batchId,
          approvalId,
          expectedBindingHash: bindingHash,
          idempotencyKey: "idem-001",
        },
      });
      const submitContent = ((submitRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      const itemResults = submitContent["itemResults"] as Array<Record<string, unknown>>;
      expect(itemResults[0]?.["reasonCode"]).toBe("CAPABILITY_UNVERIFIED");

      // Idempotent replay returns cached result without double-consuming approval
      const replayRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.submit",
        arguments: {
          batchId,
          approvalId,
          expectedBindingHash: bindingHash,
          idempotencyKey: "idem-001",
        },
      });
      const replayContent = ((replayRes.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>);
      expect(replayContent["idempotentReplay"]).toBe(true);

      // Reusing consumed approvalId with new idempotencyKey fails (single-use)
      const reuseRes = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.batches.submit",
        arguments: {
          batchId,
          approvalId,
          expectedBindingHash: bindingHash,
          idempotencyKey: "idem-002-new",
        },
      });
      expect((reuseRes.body?.["result"] as Record<string, unknown>)["isError"]).toBe(true);

      // P0-1 regression: identical content imported twice by same tenant AND by another tenant
      // must produce unique revisionIds and never collide or overwrite across tenants.
      const dupSameTenant = await hub.mcpCall(editorToken, "tools/call", {
        name: "publisher.works.import",
        arguments: {
          title: "Media Hub Architecture",
          summary: "Overview",
          markdownBody: "Paragraph one with enough body text for publishing validation.",
        },
      });
      const dupSameData = (dupSameTenant.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>;
      const origRevId = (workData["revision"] as Record<string, unknown>)["id"] as string;
      const dupSameRevId = (dupSameData["revision"] as Record<string, unknown>)["id"] as string;
      expect(dupSameRevId).not.toBe(origRevId);

      const dupOtherTenant = await hub.mcpCall(otherTenantToken, "tools/call", {
        name: "publisher.works.import",
        arguments: {
          title: "Media Hub Architecture",
          summary: "Overview",
          markdownBody: "Paragraph one with enough body text for publishing validation.",
        },
      });
      const dupOtherData = (dupOtherTenant.body?.["result"] as Record<string, unknown>)["structuredContent"] as Record<string, unknown>;
      const dupOtherRevId = (dupOtherData["revision"] as Record<string, unknown>)["id"] as string;
      expect(dupOtherRevId).not.toBe(origRevId);
      // Original tenant's revision must still be intact and readable!
      expect(await hub.store.getRevision("tenant-a", origRevId)).not.toBeNull();

      // P1-1 regression: malformed percent-encoding in sibling same-domain cookies must not cause 500 DoS
      const badCookieRes = await fetch(`${hub.baseUrl}/publish-hub/api/v1/me`, {
        headers: { Cookie: "legacy_stat=%2; broken=%ZZ" },
      });
      expect(badCookieRes.status).toBe(401);

      // P2-1 regression: malformed JSON on REST API returns 400 invalid_json, not 500
      const badJsonRes = await fetch(`${hub.baseUrl}/publish-hub/api/v1/works`, {
        method: "POST",
        headers: { Authorization: `Bearer ${editorToken}`, "Content-Type": "application/json" },
        body: "{bad-json",
      });
      expect(badJsonRes.status).toBe(400);

      // P2-2 regression: GET /auth/logout must return 405 Allow: POST
      const getLogoutRes = await fetch(`${hub.baseUrl}/publish-hub/auth/logout`, { method: "GET" });
      expect(getLogoutRes.status).toBe(405);
      expect(getLogoutRes.headers.get("allow")).toBe("POST");
    } finally {
      await hub.close();
    }
  });
});
