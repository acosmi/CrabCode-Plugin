import { canonicalSha256 } from "../../policy-gateway/src/jcs.ts";
import {
  buildUnverifiedCapability,
  type AccountRef,
  type AdapterDescriptor,
  type AttemptContext,
  type CapabilitySnapshot,
  type CompiledPayload,
  type PlatformContentType,
  type PublicationIntent,
  type PublisherAdapter,
  type RemoteRef,
  type SubmitResult,
  type ValidationReport,
} from "../../connector-sdk/src/types.ts";

const WEIBO_STATUS_RULES = {
  maxChars: 2000,
  requiresDistinctShortVariant: true,
};

const WEIBO_LONG_ARTICLE_RULES = {
  titleMaxChars: 48,
  summaryMaxChars: 140,
  tracksWrapperStatusSeparately: true,
  forbidsExtraPromoStatusByDefault: true,
};

/**
 * Weibo Official MCP / REST connector.
 *
 * Strictly separates `weibo.status` (short post) from `weibo.long_article`
 * (compound articleId + wrapperStatusId). Per spec §3.1 & §15.2, publishing a
 * `weibo.long_article` records BOTH article and wrapper status evidence and
 * NEVER auto-fires an extra promotional short status.
 */
export class WeiboOfficialAdapter implements PublisherAdapter {
  readonly #mcpEndpoint: string;

  constructor(mcpEndpoint = "https://cli.weibo.com/mcp") {
    this.#mcpEndpoint = mcpEndpoint;
  }

  descriptor(): AdapterDescriptor {
    return {
      id: "weibo-official-mcp-rest",
      platform: "weibo",
      contentTypes: ["weibo.status", "weibo.long_article"],
      transport: "official_mcp",
      version: "0.2.0",
    };
  }

  async discoverCapabilities(
    account: AccountRef,
    contentType: PlatformContentType,
    credentials?: Record<string, unknown>,
    fetchFn: typeof fetch = fetch,
  ): Promise<CapabilitySnapshot> {
    const apiKey = typeof credentials?.["apiKey"] === "string" ? credentials["apiKey"].trim() : "";
    const rules = contentType === "weibo.long_article" ? WEIBO_LONG_ARTICLE_RULES : WEIBO_STATUS_RULES;
    if (!apiKey) {
      return buildUnverifiedCapability(
        account.accountId,
        contentType,
        "official_mcp",
        "unverified",
        rules,
        {},
        "Weibo official MCP/REST credentials (apiKey) not configured; P0 live account probe required",
      );
    }

    try {
      const res = await fetchFn(this.#mcpEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "probe-tools",
          method: "tools/list",
          params: {},
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        return buildUnverifiedCapability(
          account.accountId,
          contentType,
          "official_mcp",
          "unverified",
          rules,
          {},
          `Weibo official MCP probe returned HTTP ${res.status}`,
        );
      }
      const rpc = (await res.json()) as { result?: { tools?: Array<{ name?: string }> } };
      const toolNames = (rpc.result?.tools ?? [])
        .map((t) => t.name)
        .filter((n): n is string => typeof n === "string");
      if (toolNames.length === 0) {
        return buildUnverifiedCapability(
          account.accountId,
          contentType,
          "official_mcp",
          "unverified",
          rules,
          {},
          "Weibo official MCP returned empty tool catalog",
        );
      }
      const now = new Date();
      const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const supportedOperations: Array<"save_draft" | "publish_now"> = ["save_draft", "publish_now"];
      return {
        id: `cap-${canonicalSha256({ accountId: account.accountId, contentType }).slice(0, 16)}`,
        accountId: account.accountId,
        contentType,
        capabilityStatus: "verified",
        transport: "official_mcp",
        supportedOperations,
        draftSemantics: "remote_draft",
        requiresUserPresence: false,
        supportsProviderIdempotency: false,
        supportsStatusQuery: true,
        fieldRules: { ...rules, discoveredTools: toolNames },
        mediaRules: {},
        evidenceSummary: `Verified Weibo official MCP (${toolNames.length} tools discovered)`,
        capabilityPolicyHash: canonicalSha256({ contentType, toolNames, supportedOperations }),
        checkedAt: now.toISOString(),
        expiresAt: expires.toISOString(),
      };
    } catch (err) {
      return buildUnverifiedCapability(
        account.accountId,
        contentType,
        "official_mcp",
        "unverified",
        rules,
        {},
        `Weibo official MCP unreachable: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  validate(intent: PublicationIntent, capability: CapabilitySnapshot): ValidationReport {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (intent.contentType === "weibo.status") {
      const text = (intent.wrapperText ?? intent.markdownBody).trim();
      if (!text) errors.push("weibo.status text is required");
      if (text.length > WEIBO_STATUS_RULES.maxChars) {
        errors.push(`weibo.status exceeds ${WEIBO_STATUS_RULES.maxChars} chars`);
      }
    } else if (intent.contentType === "weibo.long_article") {
      if (!intent.title.trim()) errors.push("weibo.long_article title is required");
      if (intent.title.length > WEIBO_LONG_ARTICLE_RULES.titleMaxChars) {
        errors.push(`weibo.long_article title exceeds ${WEIBO_LONG_ARTICLE_RULES.titleMaxChars} chars`);
      }
      if (!intent.htmlBody.trim()) errors.push("weibo.long_article htmlBody is required");
    } else {
      errors.push(`Unsupported contentType ${intent.contentType}`);
    }
    if (capability.capabilityStatus !== "verified") {
      warnings.push("Weibo account capability is unverified; real submission remains fail-closed");
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  compile(intent: PublicationIntent): CompiledPayload {
    const fields: Record<string, unknown> =
      intent.contentType === "weibo.long_article"
        ? {
            kind: "long_article",
            title: intent.title.trim(),
            summary: intent.summary.trim().slice(0, WEIBO_LONG_ARTICLE_RULES.summaryMaxChars),
            htmlContent: intent.htmlBody,
            wrapperText: (intent.wrapperText ?? intent.summary ?? intent.title).trim(),
            createExtraPromoStatus: false,
          }
        : {
            kind: "status",
            text: (intent.wrapperText ?? intent.markdownBody).trim(),
          };
    return {
      contentType: intent.contentType,
      fields,
      payloadSha256: canonicalSha256(fields),
    };
  }

  async submit(
    payload: CompiledPayload,
    intent: PublicationIntent,
    ctx: AttemptContext,
  ): Promise<SubmitResult> {
    const apiKey =
      typeof ctx.credentials?.["apiKey"] === "string" ? ctx.credentials["apiKey"].trim() : "";
    const toolName =
      typeof ctx.credentials?.["toolName"] === "string" ? ctx.credentials["toolName"].trim() : "";
    if (!apiKey || !toolName) {
      return {
        outcome: "permanent_error",
        itemState: "failed",
        reasonCode: "CONNECTOR_NOT_READY",
        message: "Weibo official MCP apiKey and discovered toolName are required before submit",
      };
    }

    const fetchFn = ctx.fetchFn ?? fetch;
    try {
      const res = await fetchFn(this.#mcpEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ctx.idempotencyKey,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: {
              ...payload.fields,
              operation: intent.operation,
              idempotencyKey: ctx.idempotencyKey,
            },
          },
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        return {
          outcome: res.status === 401 || res.status === 403 ? "action_required" : "ambiguous",
          itemState: res.status === 401 || res.status === 403 ? "action_required" : "unknown",
          reasonCode: `WEIBO_HTTP_${res.status}`,
          message: `Weibo official MCP returned HTTP ${res.status}`,
        };
      }
      const rpc = (await res.json()) as {
        error?: { message?: string };
        result?: {
          isError?: boolean;
          structuredContent?: {
            articleId?: string;
            articleUrl?: string;
            wrapperStatusId?: string;
            wrapperStatusUrl?: string;
            statusId?: string;
            statusUrl?: string;
            draftId?: string;
          };
        };
      };
      if (rpc.error || rpc.result?.isError) {
        return {
          outcome: "permanent_error",
          itemState: "failed",
          reasonCode: "WEIBO_TOOL_ERROR",
          message: rpc.error?.message ?? "Weibo official MCP returned tool error",
        };
      }
      const sc = rpc.result?.structuredContent;
      if (intent.operation === "save_draft" && sc?.draftId) {
        return {
          outcome: "ok",
          itemState: "remote_draft",
          reasonCode: "WEIBO_DRAFT_SAVED",
          message: "Weibo draft created with remote draftId",
          remoteRef: { draftId: sc.draftId },
          evidence: { draftId: sc.draftId, payloadSha256: payload.payloadSha256 },
        };
      }
      if (intent.contentType === "weibo.long_article" && sc?.articleId) {
        const ref: RemoteRef = {
          articleId: sc.articleId,
          ...(sc.articleUrl ? { articleUrl: sc.articleUrl, remoteUrl: sc.articleUrl } : {}),
          ...(sc.wrapperStatusId ? { wrapperStatusId: sc.wrapperStatusId } : {}),
          ...(sc.wrapperStatusUrl ? { wrapperStatusUrl: sc.wrapperStatusUrl } : {}),
        };
        return {
          outcome: "ok",
          itemState: sc.articleUrl ? "published" : "submitted",
          reasonCode: "WEIBO_LONG_ARTICLE_RECORDED",
          message: "Weibo long_article recorded with compound article/wrapper evidence (zero duplicate promo status)",
          remoteRef: ref,
          evidence: { ...ref, payloadSha256: payload.payloadSha256 },
        };
      }
      if (intent.contentType === "weibo.status" && sc?.statusId) {
        const ref: RemoteRef = {
          wrapperStatusId: sc.statusId,
          ...(sc.statusUrl ? { wrapperStatusUrl: sc.statusUrl, remoteUrl: sc.statusUrl } : {}),
        };
        return {
          outcome: "ok",
          itemState: sc.statusUrl ? "published" : "submitted",
          reasonCode: "WEIBO_STATUS_RECORDED",
          message: "Weibo status recorded with remote status evidence",
          remoteRef: ref,
          evidence: { ...ref, payloadSha256: payload.payloadSha256 },
        };
      }
      return {
        outcome: "ambiguous",
        itemState: "unknown",
        reasonCode: "WEIBO_EVIDENCE_MISSING",
        message: "Weibo response lacked remote article/status ID; reconcile required before retry",
      };
    } catch (err) {
      return {
        outcome: "ambiguous",
        itemState: "unknown",
        reasonCode: "NETWORK_AMBIGUOUS",
        message: `Weibo submit network error (reconcile required): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async reconcile(
    remote: RemoteRef | undefined,
    _intent: PublicationIntent,
    _ctx: AttemptContext,
  ): Promise<SubmitResult> {
    if (remote?.articleUrl || remote?.wrapperStatusUrl || remote?.remoteUrl) {
      return {
        outcome: "ok",
        itemState: "published",
        reasonCode: "WEIBO_RECONCILED_EVIDENCE",
        message: "Remote Weibo URL evidence present",
        remoteRef: remote,
      };
    }
    return {
      outcome: "action_required",
      itemState: "action_required",
      reasonCode: "MANUAL_RECONCILE_REQUIRED",
      message: "Verify Weibo creator timeline/draft box manually and record remote ID before retrying",
      ...(remote ? { remoteRef: remote } : {}),
    };
  }
}
