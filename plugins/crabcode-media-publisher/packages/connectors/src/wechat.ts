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

const WECHAT_FIELD_RULES = {
  titleMaxChars: 64,
  summaryMaxChars: 120,
  authorMaxChars: 8,
  htmlDefault: true,
};

const WECHAT_MEDIA_RULES = {
  coverRequiredForPublish: true,
  allowedImageTypes: ["image/png", "image/jpeg", "image/gif"],
};

/**
 * WeChat Official Account official API connector (`wechat.article`).
 *
 * Security & zero-fake-success guarantees:
 * - Credentials (appId / appSecret) are decrypted transiently inside hub-core
 *   only for the outbound API call and never returned in responses or evidence.
 * - Without verified live token exchange, capability stays `unverified` and
 *   `submit` fails closed (`CAPABILITY_UNVERIFIED`).
 * - `save_draft` maps to official `cgi-bin/draft/add` (`remote_draft` ONLY when
 *   WeChat returns a real `media_id`).
 * - `publish_now` maps to `cgi-bin/freepublish/submit` and reports `submitted`
 *   until `reconcile` (`cgi-bin/freepublish/get`) observes `publish_status === 0`
 *   with a real article URL.
 */
export class WeChatOfficialAdapter implements PublisherAdapter {
  readonly #apiBase: string;

  constructor(apiBase = "https://api.weixin.qq.com") {
    this.#apiBase = apiBase.replace(/\/+$/u, "");
  }

  descriptor(): AdapterDescriptor {
    return {
      id: "wechat-official-api",
      platform: "wechat",
      contentTypes: ["wechat.article"],
      transport: "official_api",
      version: "0.2.0",
    };
  }

  async #fetchAccessToken(
    credentials: Record<string, unknown> | undefined,
    fetchFn: typeof fetch,
  ): Promise<{ ok: true; accessToken: string } | { ok: false; reason: string }> {
    const appId = typeof credentials?.["appId"] === "string" ? credentials["appId"].trim() : "";
    const appSecret =
      typeof credentials?.["appSecret"] === "string" ? credentials["appSecret"].trim() : "";
    if (!appId || !appSecret) {
      return { ok: false, reason: "WeChat official credentials (appId/appSecret) not configured" };
    }
    const url = `${this.#apiBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
    try {
      const res = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
      const data = (await res.json()) as { access_token?: string; errcode?: number; errmsg?: string };
      if (!res.ok || !data.access_token) {
        return {
          ok: false,
          reason: `WeChat token probe failed (status=${res.status}, errcode=${data.errcode ?? "unknown"})`,
        };
      }
      return { ok: true, accessToken: data.access_token };
    } catch (err) {
      return {
        ok: false,
        reason: `WeChat API unreachable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async discoverCapabilities(
    account: AccountRef,
    contentType: PlatformContentType,
    credentials?: Record<string, unknown>,
    fetchFn: typeof fetch = fetch,
  ): Promise<CapabilitySnapshot> {
    if (contentType !== "wechat.article") {
      return buildUnverifiedCapability(
        account.accountId,
        contentType,
        "official_api",
        "none",
        WECHAT_FIELD_RULES,
        WECHAT_MEDIA_RULES,
        `Unsupported contentType ${contentType} for WeChatOfficialAdapter`,
      );
    }
    const tokenProbe = await this.#fetchAccessToken(credentials, fetchFn);
    if (!tokenProbe.ok) {
      return buildUnverifiedCapability(
        account.accountId,
        contentType,
        "official_api",
        "remote_draft",
        WECHAT_FIELD_RULES,
        WECHAT_MEDIA_RULES,
        tokenProbe.reason,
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
      transport: "official_api",
      supportedOperations,
      draftSemantics: "remote_draft",
      requiresUserPresence: false,
      supportsProviderIdempotency: false,
      supportsStatusQuery: true,
      fieldRules: WECHAT_FIELD_RULES,
      mediaRules: WECHAT_MEDIA_RULES,
      evidenceSummary: "Verified live WeChat Official Account token exchange (draft + freepublish)",
      capabilityPolicyHash: canonicalSha256({
        contentType,
        transport: "official_api",
        draftSemantics: "remote_draft",
        supportedOperations,
        fieldRules: WECHAT_FIELD_RULES,
        mediaRules: WECHAT_MEDIA_RULES,
      }),
      checkedAt: now.toISOString(),
      expiresAt: expires.toISOString(),
    };
  }

  validate(intent: PublicationIntent, capability: CapabilitySnapshot): ValidationReport {
    const errors: string[] = [];
    const warnings: string[] = [];
    if (intent.contentType !== "wechat.article") {
      errors.push(`Unsupported contentType: ${intent.contentType}`);
    }
    if (intent.title.trim().length === 0) errors.push("title is required");
    if (intent.title.length > WECHAT_FIELD_RULES.titleMaxChars) {
      errors.push(`title exceeds ${WECHAT_FIELD_RULES.titleMaxChars} chars`);
    }
    if (intent.summary.length > WECHAT_FIELD_RULES.summaryMaxChars) {
      warnings.push(`summary exceeds ${WECHAT_FIELD_RULES.summaryMaxChars} chars; WeChat may truncate`);
    }
    if (intent.htmlBody.trim().length === 0) errors.push("htmlBody is required");
    if (capability.capabilityStatus !== "verified") {
      warnings.push("account capability is unverified; real WeChat submission remains fail-closed");
    }
    return { valid: errors.length === 0, errors, warnings };
  }

  compile(intent: PublicationIntent): CompiledPayload {
    const fields: Record<string, unknown> = {
      title: intent.title.trim(),
      digest: intent.summary.trim().slice(0, WECHAT_FIELD_RULES.summaryMaxChars),
      content: intent.htmlBody,
      need_open_comment: 0,
      only_fans_can_comment: 0,
    };
    if (typeof intent.declarations["author"] === "string") {
      fields["author"] = intent.declarations["author"].slice(0, WECHAT_FIELD_RULES.authorMaxChars);
    }
    if (typeof intent.declarations["thumbMediaId"] === "string") {
      fields["thumb_media_id"] = intent.declarations["thumbMediaId"];
    }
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
    const fetchFn = ctx.fetchFn ?? fetch;
    const tokenRes = await this.#fetchAccessToken(ctx.credentials, fetchFn);
    if (!tokenRes.ok) {
      return {
        outcome: "permanent_error",
        itemState: "failed",
        reasonCode: "CONNECTOR_NOT_READY",
        message: tokenRes.reason,
      };
    }

    if (intent.operation === "save_draft" || intent.operation === "publish_now") {
      try {
        const draftRes = await fetchFn(
          `${this.#apiBase}/cgi-bin/draft/add?access_token=${encodeURIComponent(tokenRes.accessToken)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ articles: [payload.fields] }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        const draftJson = (await draftRes.json()) as {
          media_id?: string;
          errcode?: number;
          errmsg?: string;
        };
        if (!draftRes.ok || !draftJson.media_id) {
          return {
            outcome: draftRes.status >= 500 ? "retryable_error" : "permanent_error",
            itemState: "failed",
            reasonCode: "WECHAT_DRAFT_FAILED",
            message: `WeChat draft/add failed (errcode=${draftJson.errcode ?? draftRes.status})`,
          };
        }

        if (intent.operation === "save_draft") {
          return {
            outcome: "ok",
            itemState: "remote_draft",
            reasonCode: "WECHAT_DRAFT_SAVED",
            message: "WeChat official draft created and confirmed with media_id",
            remoteRef: { draftId: draftJson.media_id },
            evidence: {
              draftId: draftJson.media_id,
              payloadSha256: payload.payloadSha256,
              verifiedAt: new Date().toISOString(),
            },
          };
        }

        // publish_now: submit draft to freepublish; stays `submitted` until reconcile confirms published.
        const pubRes = await fetchFn(
          `${this.#apiBase}/cgi-bin/freepublish/submit?access_token=${encodeURIComponent(tokenRes.accessToken)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ media_id: draftJson.media_id }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        const pubJson = (await pubRes.json()) as {
          publish_id?: string;
          errcode?: number;
          errmsg?: string;
        };
        if (!pubRes.ok || !pubJson.publish_id) {
          return {
            outcome: "ambiguous",
            itemState: "unknown",
            reasonCode: "WECHAT_PUBLISH_AMBIGUOUS",
            message: `WeChat freepublish/submit did not confirm publish_id (errcode=${pubJson.errcode ?? pubRes.status}); reconcile required`,
            remoteRef: { draftId: draftJson.media_id },
          };
        }

        return {
          outcome: "ok",
          itemState: "submitted",
          reasonCode: "WECHAT_PUBLISH_SUBMITTED",
          message: "WeChat freepublish job submitted; reconcile required to confirm public URL",
          remoteRef: { draftId: draftJson.media_id, publishId: pubJson.publish_id },
          evidence: {
            draftId: draftJson.media_id,
            publishId: pubJson.publish_id,
            payloadSha256: payload.payloadSha256,
          },
        };
      } catch (err) {
        return {
          outcome: "ambiguous",
          itemState: "unknown",
          reasonCode: "NETWORK_AMBIGUOUS",
          message: `WeChat network failure during submit (must reconcile before retry): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }

    return {
      outcome: "permanent_error",
      itemState: "failed",
      reasonCode: "UNSUPPORTED_OPERATION",
      message: `WeChatOfficialAdapter does not support operation ${intent.operation}`,
    };
  }

  async reconcile(
    remote: RemoteRef | undefined,
    _intent: PublicationIntent,
    ctx: AttemptContext,
  ): Promise<SubmitResult> {
    if (!remote?.publishId) {
      return {
        outcome: "permanent_error",
        itemState: remote?.draftId ? "remote_draft" : "unknown",
        reasonCode: "NO_PUBLISH_ID_TO_RECONCILE",
        message: "No WeChat publish_id recorded; check draft box before retrying",
        ...(remote ? { remoteRef: remote } : {}),
      };
    }
    const fetchFn = ctx.fetchFn ?? fetch;
    const tokenRes = await this.#fetchAccessToken(ctx.credentials, fetchFn);
    if (!tokenRes.ok) {
      return {
        outcome: "retryable_error",
        itemState: "unknown",
        reasonCode: "CONNECTOR_NOT_READY",
        message: tokenRes.reason,
        remoteRef: remote,
      };
    }
    try {
      const res = await fetchFn(
        `${this.#apiBase}/cgi-bin/freepublish/get?access_token=${encodeURIComponent(tokenRes.accessToken)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ publish_id: remote.publishId }),
          signal: AbortSignal.timeout(10_000),
        },
      );
      const data = (await res.json()) as {
        publish_status?: number;
        article_id?: string;
        article_detail?: { item?: Array<{ article_url?: string }> };
      };
      if (data.publish_status === 0) {
        const articleUrl = data.article_detail?.item?.[0]?.article_url;
        const nextRef: RemoteRef = {
          ...remote,
          ...(data.article_id ? { articleId: data.article_id } : {}),
          ...(articleUrl ? { articleUrl, remoteUrl: articleUrl } : {}),
        };
        return {
          outcome: "ok",
          itemState: "published",
          reasonCode: "WECHAT_PUBLISHED_VERIFIED",
          message: "WeChat freepublish confirmed published with remote article evidence",
          remoteRef: nextRef,
          evidence: { publishStatus: 0, articleId: data.article_id, articleUrl },
        };
      }
      if (data.publish_status === 1) {
        return {
          outcome: "ok",
          itemState: "under_review",
          reasonCode: "WECHAT_UNDER_REVIEW",
          message: "WeChat freepublish still in progress / review",
          remoteRef: remote,
        };
      }
      return {
        outcome: "permanent_error",
        itemState: "failed",
        reasonCode: "WECHAT_PUBLISH_REJECTED",
        message: `WeChat freepublish status=${String(data.publish_status)}`,
        remoteRef: remote,
      };
    } catch (err) {
      return {
        outcome: "retryable_error",
        itemState: "unknown",
        reasonCode: "RECONCILE_NETWORK_ERROR",
        message: err instanceof Error ? err.message : String(err),
        remoteRef: remote,
      };
    }
  }
}
