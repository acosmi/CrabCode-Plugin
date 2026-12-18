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

const TOUTIAO_ARTICLE_RULES = {
  titleMinChars: 5,
  titleMaxChars: 30,
  targetOrigin: "https://mp.toutiao.com",
  targetRoute: "/profile_v4/graphic/publish",
  requiresEdgeReadback: true,
};

const TOUTIAO_MICRO_POST_RULES = {
  maxChars: 2000,
  targetOrigin: "https://mp.toutiao.com",
  targetRoute: "/profile_v4/weitoutiao/publish",
  requiresEdgeReadback: true,
};

/**
 * Toutiao local Browser Edge connector (`toutiao.article`, `toutiao.micro_post`).
 *
 * Guarantees:
 * - Cookies, SMS codes, and logged-in creator sessions stay exclusively on the
 *   user's local browser (Edge extension) — NEVER uploaded to Hub.
 * - Filling the browser form without a confirmed remote draft ID yields
 *   `prepared_local` (NEVER `published` or `remote_draft`).
 * - Cross-format (`toutiao.article` vs `toutiao.micro_post`) semantic similarity
 *   blocking is enforced at `variants.prepare` and `batches.prepare` in hub-core.
 */
export class ToutiaoEdgeAdapter implements PublisherAdapter {
  descriptor(): AdapterDescriptor {
    return {
      id: "toutiao-browser-edge",
      platform: "toutiao",
      contentTypes: ["toutiao.article", "toutiao.micro_post"],
      transport: "browser_edge",
      version: "0.2.0",
    };
  }

  async discoverCapabilities(
    account: AccountRef,
    contentType: PlatformContentType,
  ): Promise<CapabilitySnapshot> {
    const rules =
      contentType === "toutiao.micro_post" ? TOUTIAO_MICRO_POST_RULES : TOUTIAO_ARTICLE_RULES;
    if (!account.edgeDeviceId) {
      return buildUnverifiedCapability(
        account.accountId,
        contentType,
        "browser_edge",
        "prepared_local",
        rules,
        {},
        "No paired local Edge device linked to this Toutiao account; browser login stays on user device",
      );
    }
    return buildUnverifiedCapability(
      account.accountId,
      contentType,
      "browser_edge",
      "prepared_local",
      rules,
      {},
      "Paired Edge device present; P0 real-account selector & readback probe required before enabling publish_now",
    );
  }

  validate(intent: PublicationIntent, capability: CapabilitySnapshot): ValidationReport {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (intent.contentType === "toutiao.article") {
      const titleLen = intent.title.trim().length;
      if (titleLen < TOUTIAO_ARTICLE_RULES.titleMinChars || titleLen > TOUTIAO_ARTICLE_RULES.titleMaxChars) {
        errors.push(
          `toutiao.article title must be ${TOUTIAO_ARTICLE_RULES.titleMinChars}-${TOUTIAO_ARTICLE_RULES.titleMaxChars} chars`,
        );
      }
      if (!intent.htmlBody.trim()) errors.push("toutiao.article htmlBody is required");
    } else if (intent.contentType === "toutiao.micro_post") {
      const body = (intent.wrapperText ?? intent.markdownBody).trim();
      if (!body) errors.push("toutiao.micro_post body is required");
      if (body.length > TOUTIAO_MICRO_POST_RULES.maxChars) {
        errors.push(`toutiao.micro_post exceeds ${TOUTIAO_MICRO_POST_RULES.maxChars} chars`);
      }
    } else {
      errors.push(`Unsupported contentType ${intent.contentType}`);
    }
    if (!intent.account.edgeDeviceId) {
      errors.push("Toutiao account requires a paired local Edge device");
    }
    if (capability.capabilityStatus !== "verified" && intent.operation === "publish_now") {
      warnings.push("publish_now blocked until P0 Edge probe verifies account & selector canary");
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  compile(intent: PublicationIntent): CompiledPayload {
    const rules =
      intent.contentType === "toutiao.micro_post" ? TOUTIAO_MICRO_POST_RULES : TOUTIAO_ARTICLE_RULES;
    const fields: Record<string, unknown> = {
      contentType: intent.contentType,
      targetOrigin: rules.targetOrigin,
      targetRoute: rules.targetRoute,
      expectedAccountFingerprint: intent.account.accountFingerprint,
      title: intent.title.trim(),
      bodyMarkdown: intent.markdownBody,
      bodyHtml: intent.htmlBody,
      wrapperText: intent.wrapperText ?? "",
      operation: intent.operation,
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
    if (!intent.account.edgeDeviceId || !ctx.enqueueEdgeJob) {
      return {
        outcome: "action_required",
        itemState: "action_required",
        reasonCode: "EDGE_DEVICE_REQUIRED",
        message: "Pair and open the local CrabPublish Edge browser extension before dispatching Toutiao tasks",
      };
    }
    if (intent.operation === "publish_now") {
      return {
        outcome: "permanent_error",
        itemState: "failed",
        reasonCode: "PUBLISH_NOW_GATED_PENDING_P0",
        message: "Toutiao publish_now stays fail-closed until P0 live account & selector verification passes; use prepare_local",
      };
    }
    const { edgeJobId } = await ctx.enqueueEdgeJob({
      ...payload.fields,
      payloadSha256: payload.payloadSha256,
      approvalId: ctx.approvalId,
      bindingHash: ctx.bindingHash,
      idempotencyKey: ctx.idempotencyKey,
    });
    return {
      outcome: "ok",
      itemState: "prepared_local",
      reasonCode: "EDGE_JOB_QUEUED_FOR_LOCAL_PREPARE",
      message: "Dispatched to paired local Edge extension for local form fill + readback (not published)",
      remoteRef: { edgeJobId },
      evidence: { edgeJobId, payloadSha256: payload.payloadSha256 },
    };
  }

  async reconcile(
    remote: RemoteRef | undefined,
    _intent: PublicationIntent,
    _ctx: AttemptContext,
  ): Promise<SubmitResult> {
    if (remote?.remoteUrl || remote?.articleUrl) {
      return {
        outcome: "ok",
        itemState: "published",
        reasonCode: "TOUTIAO_EVIDENCE_PRESENT",
        message: "Toutiao remote URL recorded via verified Edge readback",
        remoteRef: remote,
      };
    }
    return {
      outcome: "action_required",
      itemState: "action_required",
      reasonCode: "EDGE_RECONCILE_REQUIRED",
      message: "Open local Edge extension on mp.toutiao.com works list to reconcile before retrying",
      ...(remote ? { remoteRef: remote } : {}),
    };
  }
}
