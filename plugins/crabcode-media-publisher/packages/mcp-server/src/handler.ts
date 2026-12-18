import type { PlatformContentType, PlatformId, PublishOperation, RemoteRef, TransportKind } from "../../connector-sdk/src/types.ts";
import {
  assertHasScope,
  TokenVerificationError,
  type AuthenticatedPrincipal,
} from "../../policy-gateway/src/jwks-auth.ts";
import { CrabPublishHubService, HubDomainError } from "../../hub-core/src/service.ts";

export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SUPPORTED_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

export const SCOPE_READ = "media_publish:read";
export const SCOPE_WRITE = "media_publish:write";
export const SCOPE_APPROVE = "media_publish:approve";

interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface McpToolSpec {
  name: string;
  description: string;
  requiredScope: string;
  annotations: McpToolAnnotations;
  inputSchema: Record<string, unknown>;
}

export const PUBLISHER_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "publisher.accounts.list",
    description: "List connected publishing accounts and their verified/unverified capability snapshots for the current tenant.",
    requiredScope: SCOPE_READ,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "publisher.accounts.connect",
    description: "Register or update a platform publishing account (official API or paired local Edge device). Credentials are encrypted in the server vault and never echoed back.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["platform", "displayName", "accountFingerprint", "transport"],
      properties: {
        platform: { type: "string", enum: ["wechat", "weibo", "toutiao", "dayu", "jianshu"] },
        displayName: { type: "string", minLength: 1 },
        accountFingerprint: { type: "string", minLength: 1 },
        transport: { type: "string", enum: ["official_api", "official_mcp", "browser_edge"] },
        edgeDeviceId: { type: "string" },
        contentTypes: { type: "array", items: { type: "string" } },
        credentials: { type: "object" },
        probeNow: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.capabilities.get",
    description: "Read registered connector descriptors and per-account capability snapshots (verified, unverified, or degraded).",
    requiredScope: SCOPE_READ,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: { accountId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.works.import",
    description: "Import a MediaOps package or Markdown/HTML draft as an immutable frozen Work + Revision with canonical SHA-256 content hash.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["title", "markdownBody"],
      properties: {
        title: { type: "string", minLength: 1 },
        summary: { type: "string" },
        markdownBody: { type: "string", minLength: 1 },
        htmlBody: { type: "string" },
        sourceKind: { type: "string", enum: ["media_ops_package", "markdown_import", "html_import"] },
        sourcePackageId: { type: "string" },
        sourcePackageHash: { type: "string" },
        assets: { type: "array", items: { type: "object" } },
        declarations: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.variants.prepare",
    description: "Compile and validate a target-specific variant for a frozen revision, including Toutiao cross-format semantic deduplication checks.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["workId", "accountId", "contentType"],
      properties: {
        workId: { type: "string", minLength: 1 },
        revisionId: { type: "string" },
        accountId: { type: "string", minLength: 1 },
        contentType: {
          type: "string",
          enum: [
            "wechat.article",
            "weibo.status",
            "weibo.long_article",
            "toutiao.article",
            "toutiao.micro_post",
            "dayu.article",
            "jianshu.article",
          ],
        },
        title: { type: "string" },
        summary: { type: "string" },
        wrapperText: { type: "string" },
        operation: { type: "string", enum: ["prepare_local", "save_draft", "schedule", "publish_now"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.variants.get",
    description: "Fetch a prepared variant including its compiled fields, validation report, similarity warnings, and canonical variantSha256.",
    requiredScope: SCOPE_READ,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["variantId"],
      properties: { variantId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.create",
    description: "Create a multi-target publication batch bound to frozen variant hashes and canonical targetSetHash/bindingHash.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["workId", "targets"],
      properties: {
        workId: { type: "string", minLength: 1 },
        revisionId: { type: "string" },
        targets: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["variantId", "operation"],
            properties: {
              variantId: { type: "string", minLength: 1 },
              operation: { type: "string", enum: ["prepare_local", "save_draft", "schedule", "publish_now"] },
              scheduledAt: { type: "string" },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.prepare",
    description: "Run pre-approval readiness checks (validation, similarity blocks, capability verification status, circuit breaker) on all items in a batch.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["batchId"],
      properties: { batchId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.request_approval",
    description: "Move a prepared batch into awaiting_approval and return its bindingHash for distinct human reviewer approval in the Web Workbench.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["batchId"],
      properties: {
        batchId: { type: "string", minLength: 1 },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.submit",
    description: "Execute an approved publication batch. Accepts ONLY batchId, single-use approvalId, expectedBindingHash, and idempotencyKey; never accepts free-form content or confirmed=true.",
    requiredScope: SCOPE_APPROVE,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["batchId", "approvalId", "expectedBindingHash", "idempotencyKey"],
      properties: {
        batchId: { type: "string", minLength: 1 },
        approvalId: { type: "string", minLength: 1 },
        expectedBindingHash: { type: "string", minLength: 16 },
        idempotencyKey: { type: "string", minLength: 4 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.get",
    description: "Fetch a batch, all its target items, remote evidence, and approval receipts.",
    requiredScope: SCOPE_READ,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["batchId"],
      properties: { batchId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.items.reconcile",
    description: "Reconcile an ambiguous/unknown or submitted publication item against the remote platform or observed remoteRef before any retry.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["itemId"],
      properties: {
        itemId: { type: "string", minLength: 1 },
        observedRemoteRef: { type: "object" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.items.retry",
    description: "Queue a failed item for retry. Blocked if item state is unknown (must reconcile first) or if the 3-failure circuit breaker is open.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["itemId"],
      properties: { itemId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.actions.resume",
    description: "Resume an item paused in action_required after the human completed local login, SMS verification, or CAPTCHA.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["itemId", "resolutionNote"],
      properties: {
        itemId: { type: "string", minLength: 1 },
        resolutionNote: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "publisher.batches.cancel",
    description: "Cancel only un-dispatched items in a batch. Already submitted or published items are preserved and never falsely reported as rolled back.",
    requiredScope: SCOPE_WRITE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["batchId"],
      properties: { batchId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
];

const TOOL_BY_NAME = new Map(PUBLISHER_MCP_TOOLS.map((t) => [t.name, t]));

export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export interface McpDispatchResult {
  httpStatus: number;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}

function rpcError(id: unknown, code: number, message: string, data?: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function rpcResult(id: unknown, result: unknown): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    result,
  };
}

function asObj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function reqStr(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== "string" || val.trim() === "") {
    throw new HubDomainError("INVALID_PARAMS", `Missing required string parameter: ${key}`);
  }
  return val.trim();
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== "string") {
    throw new HubDomainError("INVALID_PARAMS", `Parameter ${key} must be a string`);
  }
  return val;
}

export class CrabPublishMcpHandler {
  readonly #service: CrabPublishHubService;
  readonly #serverVersion: string;

  constructor(service: CrabPublishHubService, serverVersion = "0.2.0") {
    this.#service = service;
    this.#serverVersion = serverVersion;
  }

  async handleJsonRpc(
    principal: AuthenticatedPrincipal,
    rawBody: unknown,
  ): Promise<McpDispatchResult> {
    if (Array.isArray(rawBody)) {
      return {
        httpStatus: 400,
        body: rpcError(null, -32600, "JSON-RPC batch requests are not supported"),
      };
    }
    if (!rawBody || typeof rawBody !== "object") {
      return {
        httpStatus: 400,
        body: rpcError(null, -32600, "Invalid JSON-RPC request object"),
      };
    }

    const req = rawBody as JsonRpcRequest;
    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return {
        httpStatus: 400,
        body: rpcError(req.id ?? null, -32600, "Invalid JSON-RPC 2.0 envelope"),
      };
    }

    // Notifications (no id field) receive HTTP 202 Accepted with empty body per Streamable HTTP spec.
    const isNotification = req.id === undefined;
    if (req.method.startsWith("notifications/") || isNotification) {
      return { httpStatus: 202 };
    }

    switch (req.method) {
      case "initialize": {
        assertHasScope(principal, SCOPE_READ);
        const params = asObj(req.params);
        const clientVersion =
          typeof params["protocolVersion"] === "string" && MCP_SUPPORTED_VERSIONS.has(params["protocolVersion"])
            ? params["protocolVersion"]
            : MCP_PROTOCOL_VERSION;
        return {
          httpStatus: 200,
          body: rpcResult(req.id, {
            protocolVersion: clientVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "crabpublish-hub",
              version: this.#serverVersion,
            },
          }),
        };
      }

      case "ping": {
        return {
          httpStatus: 200,
          body: rpcResult(req.id, {}),
        };
      }

      case "tools/list": {
        assertHasScope(principal, SCOPE_READ);
        return {
          httpStatus: 200,
          body: rpcResult(req.id, {
            tools: PUBLISHER_MCP_TOOLS.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: t.annotations,
            })),
          }),
        };
      }

      case "tools/call": {
        const params = asObj(req.params);
        const toolName = typeof params["name"] === "string" ? params["name"] : "";
        const spec = TOOL_BY_NAME.get(toolName);
        if (!spec) {
          return {
            httpStatus: 200,
            body: rpcError(req.id, -32602, `Unknown tool: ${toolName}`),
          };
        }

        // Enforce exact scope per tool; insufficient scope yields HTTP 403.
        assertHasScope(principal, spec.requiredScope);

        const args = asObj(params["arguments"]);
        try {
          const data = await this.#invokeTool(principal, toolName, args);
          return {
            httpStatus: 200,
            body: rpcResult(req.id, {
              content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            }),
          };
        } catch (err) {
          if (err instanceof TokenVerificationError) throw err;
          const domainErr =
            err instanceof HubDomainError
              ? err
              : new HubDomainError("INTERNAL_ERROR", err instanceof Error ? err.message : String(err), 500);
          const errorPayload = {
            error: domainErr.code,
            message: domainErr.message,
            ...(domainErr.details ? { details: domainErr.details } : {}),
          };
          return {
            httpStatus: 200,
            body: rpcResult(req.id, {
              content: [{ type: "text", text: JSON.stringify(errorPayload, null, 2) }],
              structuredContent: errorPayload,
              isError: true,
            }),
          };
        }
      }

      default:
        return {
          httpStatus: 200,
          body: rpcError(req.id, -32601, `Method not found: ${req.method}`),
        };
    }
  }

  async #invokeTool(
    principal: AuthenticatedPrincipal,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (toolName) {
      case "publisher.accounts.list":
        return await this.#service.listAccounts(principal);

      case "publisher.accounts.connect": {
        const edgeDeviceId = optStr(args, "edgeDeviceId");
        const credentials =
          args["credentials"] && typeof args["credentials"] === "object" && !Array.isArray(args["credentials"])
            ? (args["credentials"] as Record<string, unknown>)
            : undefined;
        const contentTypes = Array.isArray(args["contentTypes"])
          ? (args["contentTypes"].filter((v): v is PlatformContentType => typeof v === "string") as PlatformContentType[])
          : undefined;
        return await this.#service.connectAccount(principal, {
          platform: reqStr(args, "platform") as PlatformId,
          displayName: reqStr(args, "displayName"),
          accountFingerprint: reqStr(args, "accountFingerprint"),
          transport: reqStr(args, "transport") as TransportKind,
          ...(edgeDeviceId ? { edgeDeviceId } : {}),
          ...(credentials ? { credentials } : {}),
          ...(contentTypes ? { contentTypes } : {}),
          ...(typeof args["probeNow"] === "boolean" ? { probeNow: args["probeNow"] } : {}),
        });
      }

      case "publisher.capabilities.get":
        return await this.#service.getCapabilities(principal, optStr(args, "accountId"));

      case "publisher.works.import": {
        const summary = optStr(args, "summary");
        const htmlBody = optStr(args, "htmlBody");
        const rawSourceKind = optStr(args, "sourceKind");
        const sourceKind =
          rawSourceKind === "markdown"
            ? "markdown_import"
            : rawSourceKind === "html"
              ? "html_import"
              : (rawSourceKind as "media_ops_package" | "markdown_import" | "html_import" | undefined);
        const sourcePackageId = optStr(args, "sourcePackageId");
        const sourcePackageHash = optStr(args, "sourcePackageHash");
        const assets = Array.isArray(args["assets"])
          ? (args["assets"].filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object") as Array<
              Record<string, unknown>
            >)
          : undefined;
        const declarations =
          args["declarations"] && typeof args["declarations"] === "object" && !Array.isArray(args["declarations"])
            ? (args["declarations"] as Record<string, unknown>)
            : undefined;
        return await this.#service.importWork(principal, {
          title: reqStr(args, "title"),
          markdownBody: reqStr(args, "markdownBody"),
          ...(summary !== undefined ? { summary } : {}),
          ...(htmlBody !== undefined ? { htmlBody } : {}),
          ...(sourceKind ? { sourceKind } : {}),
          ...(sourcePackageId ? { sourcePackageId } : {}),
          ...(sourcePackageHash ? { sourcePackageHash } : {}),
          ...(assets ? { assets } : {}),
          ...(declarations ? { declarations } : {}),
        });
      }

      case "publisher.variants.prepare": {
        const revisionId = optStr(args, "revisionId");
        const title = optStr(args, "title");
        const summary = optStr(args, "summary");
        const wrapperText = optStr(args, "wrapperText");
        const operation = optStr(args, "operation") as PublishOperation | undefined;
        return await this.#service.prepareVariant(principal, {
          workId: reqStr(args, "workId"),
          accountId: reqStr(args, "accountId"),
          contentType: reqStr(args, "contentType") as PlatformContentType,
          ...(revisionId ? { revisionId } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(wrapperText !== undefined ? { wrapperText } : {}),
          ...(operation ? { operation } : {}),
        });
      }

      case "publisher.variants.get":
        return await this.#service.getVariant(principal, reqStr(args, "variantId"));

      case "publisher.batches.create": {
        const revisionId = optStr(args, "revisionId");
        const rawTargets = Array.isArray(args["targets"]) ? args["targets"] : [];
        const targets = rawTargets.map((item) => {
          const obj = asObj(item);
          const scheduledAt = optStr(obj, "scheduledAt");
          return {
            variantId: reqStr(obj, "variantId"),
            operation: reqStr(obj, "operation") as PublishOperation,
            ...(scheduledAt ? { scheduledAt } : {}),
          };
        });
        return await this.#service.createBatch(principal, {
          workId: reqStr(args, "workId"),
          ...(revisionId ? { revisionId } : {}),
          targets,
        });
      }

      case "publisher.batches.prepare":
        return await this.#service.prepareBatch(principal, reqStr(args, "batchId"));

      case "publisher.batches.request_approval":
        return await this.#service.requestApproval(principal, reqStr(args, "batchId"), optStr(args, "note") ?? "");

      case "publisher.batches.submit": {
        // Hard security invariant: submit NEVER accepts free-form text or confirmed=true.
        for (const forbidden of ["confirmed", "markdownBody", "htmlBody", "title", "body", "content"]) {
          if (forbidden in args) {
            throw new HubDomainError(
              "FORBIDDEN_SUBMIT_PARAMETER",
              `publisher.batches.submit rejects free-form or boolean bypass parameter "${forbidden}"`,
              400,
            );
          }
        }
        return await this.#service.submitBatch(principal, {
          batchId: reqStr(args, "batchId"),
          approvalId: reqStr(args, "approvalId"),
          expectedBindingHash: reqStr(args, "expectedBindingHash"),
          idempotencyKey: reqStr(args, "idempotencyKey"),
        });
      }

      case "publisher.batches.get":
        return await this.#service.getBatch(principal, reqStr(args, "batchId"));

      case "publisher.items.reconcile": {
        const observedRemoteRef =
          args["observedRemoteRef"] &&
          typeof args["observedRemoteRef"] === "object" &&
          !Array.isArray(args["observedRemoteRef"])
            ? (args["observedRemoteRef"] as RemoteRef)
            : undefined;
        return await this.#service.reconcileItem(principal, reqStr(args, "itemId"), observedRemoteRef);
      }

      case "publisher.items.retry":
        return await this.#service.retryItem(principal, reqStr(args, "itemId"));

      case "publisher.actions.resume":
        return await this.#service.resumeAction(principal, reqStr(args, "itemId"), reqStr(args, "resolutionNote"));

      case "publisher.batches.cancel":
        return await this.#service.cancelBatch(principal, reqStr(args, "batchId"));

      default:
        throw new HubDomainError("UNKNOWN_TOOL", `Unsupported tool: ${toolName}`, 404);
    }
  }
}
