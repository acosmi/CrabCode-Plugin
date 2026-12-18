import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  assertHasScope,
  LocalJwksVerifier,
  TokenVerificationError,
  type AuthenticatedPrincipal,
} from "../../../packages/policy-gateway/src/jwks-auth.ts";
import { SecretsVault } from "../../../packages/policy-gateway/src/vault.ts";
import type { HubStore } from "../../../packages/hub-core/src/store.ts";
import { CrabPublishHubService, HubDomainError } from "../../../packages/hub-core/src/service.ts";
import {
  CrabPublishMcpHandler,
  SCOPE_APPROVE,
  SCOPE_READ,
  SCOPE_WRITE,
} from "../../../packages/mcp-server/src/handler.ts";
import type { HubServerConfig } from "./config.ts";
import { WebOidcSessionManager } from "./oidc-web.ts";
import { renderWorkbenchHtml, WORKBENCH_CLIENT_JS } from "./workbench-ui.ts";
import type {
  PlatformContentType,
  PlatformId,
  PublishOperation,
  RemoteRef,
  TransportKind,
} from "../../../packages/connector-sdk/src/types.ts";

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap

export interface HubAppDeps {
  config: HubServerConfig;
  store: HubStore;
  vault: SecretsVault;
  verifier: LocalJwksVerifier;
  service: CrabPublishHubService;
  fetchFn?: typeof fetch;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 10 MiB limit");
  }
}

class InvalidJsonBodyError extends Error {
  constructor() {
    super("Malformed JSON request body");
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidJsonBodyError();
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.end(JSON.stringify(body));
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

export function createHubHttpApp(deps: HubAppDeps): {
  server: Server;
  service: CrabPublishHubService;
  mcpHandler: CrabPublishMcpHandler;
} {
  const { config, store, vault, verifier, service } = deps;
  const mcpHandler = new CrabPublishMcpHandler(service, "0.2.0");
  const webSessions = new WebOidcSessionManager({
    config,
    store,
    vault,
    verifier,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });

  const allScopes = `${SCOPE_READ} ${SCOPE_WRITE} ${SCOPE_APPROVE}`;
  const prmDocument = {
    resource: config.mcpResourceUrl,
    authorization_servers: [config.acosmiIssuer],
    scopes_supported: [SCOPE_READ, SCOPE_WRITE, SCOPE_APPROVE],
    bearer_methods_supported: ["header"],
    resource_documentation: `${config.publicBaseUrl}/app`,
  };

  function wwwAuthHeader(opts?: { error?: string; description?: string; scope?: string }): string {
    const parts = [
      `resource_metadata="${config.prmUrl}"`,
      `scope="${opts?.scope ?? allScopes}"`,
    ];
    if (opts?.error) parts.unshift(`error="${opts.error}"`);
    if (opts?.description) parts.push(`error_description="${opts.description.replace(/"/gu, "'")}"`);
    return `Bearer ${parts.join(", ")}`;
  }

  async function authenticateBearerOnly(req: IncomingMessage): Promise<AuthenticatedPrincipal> {
    const token = extractBearer(req);
    if (!token) {
      throw new TokenVerificationError("invalid_token", "missing bearer token");
    }
    return await verifier.verifyBearerToken(token);
  }

  async function authenticateApi(req: IncomingMessage): Promise<AuthenticatedPrincipal> {
    const token = extractBearer(req);
    if (token) {
      return await verifier.verifyBearerToken(token);
    }
    const sessionPrincipal = await webSessions.resolveSessionPrincipal(req);
    if (sessionPrincipal) {
      if (!webSessions.verifySameOriginCsrf(req)) {
        throw new HubDomainError("CSRF_ORIGIN_MISMATCH", "Cross-origin state-changing web request blocked", 403);
      }
      return sessionPrincipal;
    }
    throw new TokenVerificationError("invalid_token", "authentication required");
  }

  const prmPaths = new Set<string>([
    `/.well-known/oauth-protected-resource${config.basePath}/mcp`,
    `/.well-known/oauth-protected-resource${config.basePath}/mcp/`,
  ]);
  if (config.basePath === "") {
    prmPaths.add("/.well-known/oauth-protected-resource");
    prmPaths.add("/.well-known/oauth-protected-resource/");
  }

  function stripBasePath(pathname: string): string | null {
    if (!config.basePath) return pathname;
    if (pathname === config.basePath) return "/";
    if (pathname.startsWith(`${config.basePath}/`)) {
      return pathname.slice(config.basePath.length);
    }
    return null;
  }

  const workbenchHtml = renderWorkbenchHtml({
    basePath: config.basePath,
    mcpResourceUrl: config.mcpResourceUrl,
    prmUrl: config.prmUrl,
  });

  const server = createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host ?? `${config.host}:${config.port}`;
      const url = new URL(req.url ?? "/", `http://${hostHeader}`);
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = url.pathname;

      // 1. RFC 9728 Protected Resource Metadata (exact paths)
      if (prmPaths.has(pathname)) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET, HEAD" });
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.setHeader("Cache-Control", "public, max-age=300");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (method === "HEAD") {
          res.end();
        } else {
          res.end(JSON.stringify(prmDocument));
        }
        return;
      }

      const relPath = stripBasePath(pathname);
      if (relPath === null) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      // 2. Health probes
      if (relPath === "/health/live" && (method === "GET" || method === "HEAD")) {
        sendJson(res, 200, { status: "ok", service: "crabpublish-hub", version: "0.2.0" });
        return;
      }
      if (relPath === "/health/ready" && (method === "GET" || method === "HEAD")) {
        const ready = await store.checkReady();
        sendJson(res, ready.ok ? 200 : 503, {
          status: ready.ok ? "ready" : "not_ready",
          service: "crabpublish-hub",
          version: "0.2.0",
          ...(ready.migrationVersion ? { migrationVersion: ready.migrationVersion } : {}),
          ...(ready.error ? { error: ready.error } : {}),
        });
        return;
      }

      // 3. Streamable HTTP MCP Endpoint (/mcp)
      if (relPath === "/mcp" || relPath === "/mcp/") {
        let principal: AuthenticatedPrincipal;
        try {
          principal = await authenticateBearerOnly(req);
        } catch (err) {
          const hasAuth = Boolean(req.headers.authorization);
          const msg = err instanceof Error ? err.message : "unauthorized";
          sendJson(
            res,
            401,
            { error: "invalid_token", error_description: msg },
            {
              "WWW-Authenticate": wwwAuthHeader(
                hasAuth ? { error: "invalid_token", description: msg } : {},
              ),
            },
          );
          return;
        }

        if (method === "GET" || method === "DELETE") {
          sendJson(
            res,
            405,
            { error: "method_not_allowed", message: "Stateless Streamable HTTP MCP endpoint accepts POST only" },
            { Allow: "POST" },
          );
          return;
        }
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" });
          return;
        }

        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: "payload_too_large", message: err.message });
            return;
          }
          sendJson(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: invalid JSON" },
          });
          return;
        }

        try {
          const result = await mcpHandler.handleJsonRpc(principal, body);
          if (result.httpStatus === 202) {
            res.statusCode = 202;
            res.setHeader("Cache-Control", "no-store");
            res.end();
            return;
          }
          sendJson(res, result.httpStatus, result.body ?? {}, result.headers);
        } catch (err) {
          if (err instanceof TokenVerificationError && err.code === "insufficient_scope") {
            sendJson(
              res,
              403,
              { error: "insufficient_scope", error_description: err.message },
              {
                "WWW-Authenticate": wwwAuthHeader({
                  error: "insufficient_scope",
                  description: err.message,
                }),
              },
            );
            return;
          }
          throw err;
        }
        return;
      }

      // 4. Web OIDC/OAuth Login Routes
      if (relPath === "/auth/login" && method === "GET") {
        await webSessions.startLogin(res, url.searchParams.get("return_to") ?? undefined);
        return;
      }
      if (relPath === "/auth/callback" && method === "GET") {
        await webSessions.handleCallback(url, res);
        return;
      }
      if (relPath === "/auth/logout") {
        if (method !== "POST") {
          sendJson(res, 405, { error: "method_not_allowed", message: "Logout requires POST" }, { Allow: "POST" });
          return;
        }
        if (!webSessions.verifySameOriginCsrf(req)) {
          sendJson(res, 403, { error: "CSRF_ORIGIN_MISMATCH", message: "Cross-origin logout blocked" });
          return;
        }
        await webSessions.handleLogout(req, res);
        return;
      }

      // 5. Apple-White Workbench Web UI
      if (relPath === "/" && method === "GET") {
        res.statusCode = 302;
        res.setHeader("Location", `${config.basePath}/app`);
        res.end();
        return;
      }
      if ((relPath === "/app" || relPath.startsWith("/app/")) && (method === "GET" || method === "HEAD")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        );
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "same-origin");
        res.setHeader("Cache-Control", "no-store");
        if (method === "HEAD") res.end();
        else res.end(workbenchHtml);
        return;
      }
      if (relPath === "/app-client.js" && (method === "GET" || method === "HEAD")) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        if (method === "HEAD") res.end();
        else res.end(WORKBENCH_CLIENT_JS);
        return;
      }

      // 6. Browser Edge Extension API (/edge/v1/*)
      if (relPath === "/edge/v1/pair" && method === "POST") {
        const body = asObj(await readJsonBody(req));
        const pairingCode = typeof body["pairingCode"] === "string" ? body["pairingCode"] : "";
        const deviceFingerprint =
          typeof body["deviceFingerprint"] === "string" ? body["deviceFingerprint"] : "";
        if (!pairingCode || !deviceFingerprint) {
          sendJson(res, 400, { error: "INVALID_INPUT", message: "pairingCode and deviceFingerprint are required" });
          return;
        }
        const extensionVersion =
          typeof body["extensionVersion"] === "string" ? body["extensionVersion"] : undefined;
        const supportedPlatforms = Array.isArray(body["supportedPlatforms"])
          ? (body["supportedPlatforms"].filter((p): p is PlatformId => typeof p === "string") as PlatformId[])
          : undefined;
        const paired = await service.redeemEdgePairingCode({
          pairingCode,
          deviceFingerprint,
          ...(extensionVersion ? { extensionVersion } : {}),
          ...(supportedPlatforms ? { supportedPlatforms } : {}),
        });
        sendJson(res, 200, paired);
        return;
      }

      if (relPath.startsWith("/edge/v1/")) {
        const token = extractBearer(req);
        const device = token ? await service.authenticateEdgeDevice(token) : null;
        if (!device) {
          sendJson(res, 401, { error: "invalid_device_token", message: "Valid Edge device token required" });
          return;
        }
        if (relPath === "/edge/v1/jobs/claim" && method === "POST") {
          const claimed = await service.claimEdgeJobs(device);
          sendJson(res, 200, claimed);
          return;
        }
        const reportMatch = /^\/edge\/v1\/jobs\/([^/]+)\/report$/u.exec(relPath);
        if (reportMatch && reportMatch[1] && method === "POST") {
          const body = asObj(await readJsonBody(req));
          const status = body["status"];
          if (
            status !== "prepared_local" &&
            status !== "action_required" &&
            status !== "failed" &&
            status !== "completed"
          ) {
            sendJson(res, 400, { error: "INVALID_STATUS", message: "Invalid Edge job status" });
            return;
          }
          const remoteRef =
            body["remoteRef"] && typeof body["remoteRef"] === "object" && !Array.isArray(body["remoteRef"])
              ? (body["remoteRef"] as RemoteRef)
              : undefined;
          const result = await service.reportEdgeJobResult(device, decodeURIComponent(reportMatch[1]), {
            status,
            ...(typeof body["readbackMatched"] === "boolean"
              ? { readbackMatched: body["readbackMatched"] }
              : {}),
            ...(typeof body["reasonCode"] === "string" ? { reasonCode: body["reasonCode"] } : {}),
            ...(typeof body["message"] === "string" ? { message: body["message"] } : {}),
            ...(remoteRef ? { remoteRef } : {}),
          });
          sendJson(res, 200, result);
          return;
        }
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      // 7. Live Workbench & Management REST API (/api/v1/*)
      if (relPath.startsWith("/api/v1/")) {
        const principal = await authenticateApi(req);

        if (relPath === "/api/v1/me" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, {
            userId: principal.userId,
            tenantId: principal.tenantId,
            email: principal.email,
            role: principal.role,
            scopes: [...principal.scopes],
            authType: principal.authType,
          });
          return;
        }

        if (relPath === "/api/v1/accounts" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, await service.listAccounts(principal));
          return;
        }
        if (relPath === "/api/v1/accounts" && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const body = asObj(await readJsonBody(req));
          const credentials =
            body["credentials"] && typeof body["credentials"] === "object" && !Array.isArray(body["credentials"])
              ? (body["credentials"] as Record<string, unknown>)
              : undefined;
          const resData = await service.connectAccount(principal, {
            platform: String(body["platform"] ?? "") as PlatformId,
            displayName: String(body["displayName"] ?? ""),
            accountFingerprint: String(body["accountFingerprint"] ?? ""),
            transport: String(body["transport"] ?? "official_api") as TransportKind,
            ...(typeof body["edgeDeviceId"] === "string" ? { edgeDeviceId: body["edgeDeviceId"] } : {}),
            ...(credentials ? { credentials } : {}),
            ...(typeof body["probeNow"] === "boolean" ? { probeNow: body["probeNow"] } : {}),
          });
          sendJson(res, 201, resData);
          return;
        }

        if (relPath === "/api/v1/capabilities" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          const accountId = url.searchParams.get("accountId") ?? undefined;
          sendJson(res, 200, await service.getCapabilities(principal, accountId));
          return;
        }

        if (relPath === "/api/v1/works" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, { works: await store.listWorks(principal.tenantId) });
          return;
        }
        if (relPath === "/api/v1/works" && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const body = asObj(await readJsonBody(req));
          const resData = await service.importWork(principal, {
            title: String(body["title"] ?? ""),
            markdownBody: String(body["markdownBody"] ?? ""),
            ...(typeof body["summary"] === "string" ? { summary: body["summary"] } : {}),
            ...(typeof body["htmlBody"] === "string" ? { htmlBody: body["htmlBody"] } : {}),
            ...(typeof body["sourceKind"] === "string"
              ? {
                  sourceKind: body["sourceKind"] as
                    | "media_ops_package"
                    | "markdown_import"
                    | "html_import",
                }
              : {}),
            ...(typeof body["sourcePackageId"] === "string"
              ? { sourcePackageId: body["sourcePackageId"] }
              : {}),
            ...(typeof body["sourcePackageHash"] === "string"
              ? { sourcePackageHash: body["sourcePackageHash"] }
              : {}),
          });
          sendJson(res, 201, resData);
          return;
        }

        if (relPath === "/api/v1/variants" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          const workId = url.searchParams.get("workId") ?? undefined;
          sendJson(res, 200, { variants: await store.listVariants(principal.tenantId, workId) });
          return;
        }
        if (relPath === "/api/v1/variants" && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const body = asObj(await readJsonBody(req));
          const resData = await service.prepareVariant(principal, {
            workId: String(body["workId"] ?? ""),
            accountId: String(body["accountId"] ?? ""),
            contentType: String(body["contentType"] ?? "") as PlatformContentType,
            ...(typeof body["revisionId"] === "string" ? { revisionId: body["revisionId"] } : {}),
            ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
            ...(typeof body["summary"] === "string" ? { summary: body["summary"] } : {}),
            ...(typeof body["wrapperText"] === "string" ? { wrapperText: body["wrapperText"] } : {}),
            ...(typeof body["operation"] === "string"
              ? { operation: body["operation"] as PublishOperation }
              : {}),
          });
          sendJson(res, 201, resData);
          return;
        }

        if (relPath === "/api/v1/batches" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, { batches: await store.listBatches(principal.tenantId) });
          return;
        }
        if (relPath === "/api/v1/batches" && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const body = asObj(await readJsonBody(req));
          const rawTargets = Array.isArray(body["targets"]) ? body["targets"] : [];
          const targets = rawTargets.map((t) => {
            const obj = asObj(t);
            return {
              variantId: String(obj["variantId"] ?? ""),
              operation: String(obj["operation"] ?? "save_draft") as PublishOperation,
              ...(typeof obj["scheduledAt"] === "string" ? { scheduledAt: obj["scheduledAt"] } : {}),
            };
          });
          const resData = await service.createBatch(principal, {
            workId: String(body["workId"] ?? ""),
            ...(typeof body["revisionId"] === "string" ? { revisionId: body["revisionId"] } : {}),
            targets,
          });
          sendJson(res, 201, resData);
          return;
        }

        const batchGetMatch = /^\/api\/v1\/batches\/([^/]+)$/u.exec(relPath);
        if (batchGetMatch && batchGetMatch[1] && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, await service.getBatch(principal, decodeURIComponent(batchGetMatch[1])));
          return;
        }

        const batchActionMatch =
          /^\/api\/v1\/batches\/([^/]+)\/(prepare|request-approval|approvals|submit|cancel)$/u.exec(
            relPath,
          );
        if (batchActionMatch && batchActionMatch[1] && batchActionMatch[2] && method === "POST") {
          const batchId = decodeURIComponent(batchActionMatch[1]);
          const action = batchActionMatch[2];
          const body = asObj(await readJsonBody(req));

          if (action === "prepare") {
            assertHasScope(principal, SCOPE_WRITE);
            sendJson(res, 200, await service.prepareBatch(principal, batchId));
            return;
          }
          if (action === "request-approval") {
            assertHasScope(principal, SCOPE_WRITE);
            sendJson(
              res,
              200,
              await service.requestApproval(
                principal,
                batchId,
                typeof body["note"] === "string" ? body["note"] : "",
              ),
            );
            return;
          }
          if (action === "approvals") {
            assertHasScope(principal, SCOPE_APPROVE);
            const decision = body["decision"] === "rejected" ? "rejected" : "approved";
            sendJson(
              res,
              201,
              await service.decideApproval(principal, {
                batchId,
                expectedBindingHash: String(body["expectedBindingHash"] ?? ""),
                decision,
                ...(typeof body["note"] === "string" ? { note: body["note"] } : {}),
              }),
            );
            return;
          }
          if (action === "submit") {
            assertHasScope(principal, SCOPE_APPROVE);
            sendJson(
              res,
              200,
              await service.submitBatch(principal, {
                batchId,
                approvalId: String(body["approvalId"] ?? ""),
                expectedBindingHash: String(body["expectedBindingHash"] ?? ""),
                idempotencyKey: String(body["idempotencyKey"] ?? ""),
              }),
            );
            return;
          }
          if (action === "cancel") {
            assertHasScope(principal, SCOPE_WRITE);
            sendJson(res, 200, await service.cancelBatch(principal, batchId));
            return;
          }
        }

        const itemActionMatch = /^\/api\/v1\/items\/([^/]+)\/(reconcile|retry|resume)$/u.exec(relPath);
        if (itemActionMatch && itemActionMatch[1] && itemActionMatch[2] && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const itemId = decodeURIComponent(itemActionMatch[1]);
          const action = itemActionMatch[2];
          const body = asObj(await readJsonBody(req));
          if (action === "reconcile") {
            const observedRemoteRef =
              body["observedRemoteRef"] && typeof body["observedRemoteRef"] === "object"
                ? (body["observedRemoteRef"] as RemoteRef)
                : undefined;
            sendJson(res, 200, await service.reconcileItem(principal, itemId, observedRemoteRef));
            return;
          }
          if (action === "retry") {
            sendJson(res, 200, await service.retryItem(principal, itemId));
            return;
          }
          if (action === "resume") {
            sendJson(
              res,
              200,
              await service.resumeAction(principal, itemId, String(body["resolutionNote"] ?? "resolved")),
            );
            return;
          }
        }

        if (relPath === "/api/v1/edge/pair" && method === "POST") {
          assertHasScope(principal, SCOPE_WRITE);
          const body = asObj(await readJsonBody(req));
          sendJson(
            res,
            201,
            await service.createEdgePairingCode(
              principal,
              typeof body["displayName"] === "string" ? body["displayName"] : "Local Edge Browser",
            ),
          );
          return;
        }
        if (relPath === "/api/v1/edge/devices" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, { devices: await store.listEdgeDevices(principal.tenantId) });
          return;
        }
        if (relPath === "/api/v1/audit" && method === "GET") {
          assertHasScope(principal, SCOPE_READ);
          sendJson(res, 200, { events: await store.listAuditEvents(principal.tenantId, 50) });
          return;
        }

        sendJson(res, 404, { error: "not_found" });
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large", message: err.message });
        return;
      }
      if (err instanceof InvalidJsonBodyError) {
        sendJson(res, 400, { error: "invalid_json", message: err.message });
        return;
      }
      if (err instanceof TokenVerificationError) {
        sendJson(
          res,
          err.httpStatus,
          { error: err.code, message: err.message },
          { "WWW-Authenticate": wwwAuthHeader({ error: err.code, description: err.message }) },
        );
        return;
      }
      if (err instanceof HubDomainError) {
        sendJson(res, err.httpStatus, {
          error: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        });
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: "internal_server_error", message: msg });
    }
  });

  return { server, service, mcpHandler };
}
