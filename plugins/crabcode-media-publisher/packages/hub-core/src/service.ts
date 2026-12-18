import { randomBytes, randomUUID } from "node:crypto";
import {
  canonicalSha256,
  sha256Hex,
  textShingleSimilarity,
} from "../../policy-gateway/src/jcs.ts";
import type { SecretsVault } from "../../policy-gateway/src/vault.ts";
import type { AuthenticatedPrincipal } from "../../policy-gateway/src/jwks-auth.ts";
import {
  CIRCUIT_BREAKER_THRESHOLD,
  TOUTIAO_SIMILARITY_BLOCK_THRESHOLD,
  buildUnverifiedCapability,
  platformFromContentType,
  type AccountRef,
  type PlatformContentType,
  type PlatformId,
  type PublicationIntent,
  type PublishOperation,
  type RemoteRef,
  type TransportKind,
} from "../../connector-sdk/src/types.ts";
import { ConnectorRegistry } from "../../connectors/src/index.ts";
import type { HubStore } from "./store.ts";
import type {
  AccountRecord,
  ApprovalReceiptRecord,
  AuditEventRecord,
  BatchItemRecord,
  BatchOutcome,
  BatchRecord,
  EdgeDeviceRecord,
  RevisionRecord,
  StoredCapability,
  VariantRecord,
  WorkRecord,
} from "./types.ts";

export class HubDomainError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, httpStatus = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "HubDomainError";
    this.code = code;
    this.httpStatus = httpStatus;
    if (details) this.details = details;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

const PLATFORM_EVIDENCE_HOSTS: Record<PlatformId, ReadonlySet<string>> = {
  toutiao: new Set(["mp.toutiao.com", "www.toutiao.com", "m.toutiao.com"]),
  wechat: new Set(["mp.weixin.qq.com"]),
  weibo: new Set(["weibo.com", "m.weibo.cn", "card.weibo.com"]),
  dayu: new Set(["mp.dayu.com"]),
  jianshu: new Set(["www.jianshu.com"]),
};

function isAllowedPlatformEvidenceUrl(contentType: PlatformContentType, rawUrl: string | undefined): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    const platform = platformFromContentType(contentType);
    return PLATFORM_EVIDENCE_HOSTS[platform].has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function renderSafeWhiteHtml(title: string, summary: string, markdownBody: string): string {
  const paragraphs = markdownBody
    .split(/\n{2,}/u)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p).replace(/\n/gu, "<br>")}</p>`)
    .join("\n");
  return [
    `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>`,
    `<style>html,body,article{background:#fff !important;color:#111827 !important;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;line-height:1.7;}article{max-width:720px;margin:24px auto;padding:0 16px;}</style></head>`,
    `<body><article><h1>${escapeHtml(title)}</h1>${summary ? `<p><strong>${escapeHtml(summary)}</strong></p>` : ""}${paragraphs}</article></body></html>`,
  ].join("");
}

function deriveBatchOutcome(items: BatchItemRecord[]): { phase: BatchRecord["phase"]; outcome: BatchOutcome } {
  if (items.length === 0) return { phase: "composing", outcome: "none" };
  const states = items.map((i) => i.state);
  const inFlight = states.some((s) => s === "queued" || s === "validating" || s === "retry_wait");
  const needsReconcile = states.some((s) => s === "unknown" || s === "submitted" || s === "under_review");
  if (inFlight) return { phase: "dispatching", outcome: "none" };
  if (needsReconcile) return { phase: "reconciling", outcome: "none" };

  const positive = states.filter((s) => s === "published" || s === "remote_draft" || s === "prepared_local").length;
  const cancelled = states.filter((s) => s === "cancelled").length;
  if (positive === items.length) return { phase: "terminal", outcome: "succeeded" };
  if (cancelled === items.length) return { phase: "terminal", outcome: "cancelled" };
  if (positive > 0) return { phase: "terminal", outcome: "partial" };
  return { phase: "terminal", outcome: "failed" };
}

export interface HubServiceOptions {
  store: HubStore;
  vault: SecretsVault;
  connectors?: ConnectorRegistry;
  fetchFn?: typeof fetch;
  allowSelfApprove?: boolean;
}

export class CrabPublishHubService {
  readonly store: HubStore;
  readonly #vault: SecretsVault;
  readonly #connectors: ConnectorRegistry;
  readonly #fetchFn: typeof fetch;
  readonly #allowSelfApprove: boolean;

  constructor(options: HubServiceOptions) {
    this.store = options.store;
    this.#vault = options.vault;
    this.#connectors = options.connectors ?? new ConnectorRegistry();
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#allowSelfApprove = options.allowSelfApprove ?? false;
  }

  async #audit(
    principal: AuthenticatedPrincipal,
    action: string,
    entityType: string,
    entityId: string,
    payload: Record<string, unknown>,
  ): Promise<AuditEventRecord> {
    const prevHash = await this.store.getLastAuditHash(principal.tenantId);
    const createdAt = new Date().toISOString();
    const id = `aud-${randomUUID()}`;
    const eventSha256 = canonicalSha256({
      id,
      tenantId: principal.tenantId,
      actorUserId: principal.userId,
      action,
      entityType,
      entityId,
      payload,
      prevEventSha256: prevHash,
      createdAt,
    });
    const record: AuditEventRecord = {
      id,
      tenantId: principal.tenantId,
      actorUserId: principal.userId,
      action,
      entityType,
      entityId,
      payload,
      prevEventSha256: prevHash,
      eventSha256,
      createdAt,
    };
    await this.store.appendAuditEvent(record);
    return record;
  }

  async listAccounts(principal: AuthenticatedPrincipal) {
    const accounts = await this.store.listAccounts(principal.tenantId);
    const caps = await this.store.listCapabilities(principal.tenantId);
    return {
      accounts: accounts.map((a) => ({
        ...a,
        capabilities: caps.filter((c) => c.accountId === a.id),
      })),
    };
  }

  async connectAccount(
    principal: AuthenticatedPrincipal,
    input: {
      platform: PlatformId;
      displayName: string;
      accountFingerprint: string;
      transport: TransportKind;
      edgeDeviceId?: string;
      credentials?: Record<string, unknown>;
      contentTypes?: PlatformContentType[];
      probeNow?: boolean;
    },
  ) {
    const displayName = input.displayName.trim();
    const fingerprint = input.accountFingerprint.trim();
    if (!displayName || !fingerprint) {
      throw new HubDomainError("INVALID_INPUT", "displayName and accountFingerprint are required");
    }
    const now = new Date().toISOString();
    const accountId = `acc-${canonicalSha256({
      tenantId: principal.tenantId,
      platform: input.platform,
      fingerprint,
    }).slice(0, 16)}`;

    const account: AccountRecord = {
      id: accountId,
      tenantId: principal.tenantId,
      platform: input.platform,
      displayName,
      accountFingerprint: fingerprint,
      transport: input.transport,
      ...(input.edgeDeviceId ? { edgeDeviceId: input.edgeDeviceId } : {}),
      status: "unverified",
      hasCredentials: Boolean(input.credentials && Object.keys(input.credentials).length > 0),
      createdBy: principal.userId,
      createdAt: now,
      updatedAt: now,
    };

    const encryptedCreds =
      input.credentials && Object.keys(input.credentials).length > 0
        ? {
            accountId,
            tenantId: principal.tenantId,
            blob: this.#vault.encryptJson(input.credentials, `${principal.tenantId}:${accountId}`),
            updatedAt: now,
          }
        : undefined;

    await this.store.upsertAccount(account, encryptedCreds);

    const defaultTypes: Record<PlatformId, PlatformContentType[]> = {
      wechat: ["wechat.article"],
      weibo: ["weibo.status", "weibo.long_article"],
      toutiao: ["toutiao.article", "toutiao.micro_post"],
      dayu: ["dayu.article"],
      jianshu: ["jianshu.article"],
    };
    const typesToInit = input.contentTypes?.length ? input.contentTypes : defaultTypes[input.platform];
    const snapshots: StoredCapability[] = [];

    for (const ct of typesToInit) {
      const adapter = this.#connectors.get(ct);
      const accountRef: AccountRef = {
        accountId,
        tenantId: principal.tenantId,
        platform: input.platform,
        displayName,
        accountFingerprint: fingerprint,
        transport: input.transport,
        ...(input.edgeDeviceId ? { edgeDeviceId: input.edgeDeviceId } : {}),
      };
      const snap =
        adapter && input.probeNow
          ? await adapter.discoverCapabilities(accountRef, ct, input.credentials, this.#fetchFn)
          : buildUnverifiedCapability(
              accountId,
              ct,
              input.transport,
              input.transport === "browser_edge" ? "prepared_local" : "unverified",
              {},
              {},
              "Pending P0 live account capability verification; publish_now stays fail-closed",
            );
      const stored: StoredCapability = { ...snap, tenantId: principal.tenantId };
      await this.store.upsertCapability(stored);
      snapshots.push(stored);
    }

    if (snapshots.some((s) => s.capabilityStatus === "verified")) {
      account.status = "verified";
      await this.store.upsertAccount(account);
    }

    await this.#audit(principal, "account.connect", "account", accountId, {
      platform: input.platform,
      transport: input.transport,
      hasCredentials: account.hasCredentials,
      capabilityStatuses: snapshots.map((s) => ({
        contentType: s.contentType,
        status: s.capabilityStatus,
      })),
    });

    return { account, capabilities: snapshots };
  }

  async getCapabilities(principal: AuthenticatedPrincipal, accountId?: string) {
    const capabilities = await this.store.listCapabilities(principal.tenantId, accountId);
    return {
      adapters: this.#connectors.listDescriptors(),
      capabilities,
    };
  }

  async importWork(
    principal: AuthenticatedPrincipal,
    input: {
      title: string;
      summary?: string;
      markdownBody: string;
      htmlBody?: string;
      sourceKind?: WorkRecord["sourceKind"];
      sourcePackageId?: string;
      sourcePackageHash?: string;
      assets?: Array<Record<string, unknown>>;
      declarations?: Record<string, unknown>;
    },
  ) {
    const title = input.title.trim();
    const markdownBody = input.markdownBody.trim();
    if (!title || !markdownBody) {
      throw new HubDomainError("INVALID_INPUT", "title and markdownBody are required");
    }
    const summary = (input.summary ?? "").trim();
    const htmlBody = input.htmlBody?.trim()
      ? input.htmlBody.trim()
      : renderSafeWhiteHtml(title, summary, markdownBody);
    const assets = input.assets ?? [];
    const declarations = input.declarations ?? {};

    const contentSha256 = canonicalSha256({
      title,
      summary,
      markdownBody,
      htmlBody,
      assets,
      declarations,
    });
    if (input.sourcePackageHash && input.sourcePackageHash.trim() === "") {
      throw new HubDomainError("INVALID_HASH", "sourcePackageHash cannot be blank when specified");
    }

    const now = new Date().toISOString();
    const workId = `work-${randomUUID().slice(0, 12)}`;
    // P0-1 fix: unique revision primary key per work/tenant so identical content
    // imported twice or across tenants never triggers global PK collisions or overwrites.
    const revisionId = `rev-${randomUUID().slice(0, 12)}`;

    const work: WorkRecord = {
      id: workId,
      tenantId: principal.tenantId,
      ownerUserId: principal.userId,
      title,
      sourceKind: input.sourceKind ?? "media_ops_package",
      ...(input.sourcePackageId ? { sourcePackageId: input.sourcePackageId } : {}),
      ...(input.sourcePackageHash ? { sourcePackageHash: input.sourcePackageHash } : {}),
      latestRevisionId: revisionId,
      createdAt: now,
      updatedAt: now,
    };
    const revision: RevisionRecord = {
      id: revisionId,
      workId,
      tenantId: principal.tenantId,
      revisionNumber: 1,
      title,
      summary,
      markdownBody,
      htmlBody,
      assets,
      declarations,
      contentSha256,
      frozen: true,
      createdBy: principal.userId,
      createdAt: now,
    };

    await this.store.createWorkWithRevision(work, revision);
    await this.#audit(principal, "work.import", "work", workId, {
      revisionId,
      contentSha256,
      sourceKind: work.sourceKind,
      sourcePackageId: work.sourcePackageId ?? null,
    });
    return { work, revision };
  }

  async prepareVariant(
    principal: AuthenticatedPrincipal,
    input: {
      workId: string;
      revisionId?: string;
      accountId: string;
      contentType: PlatformContentType;
      title?: string;
      summary?: string;
      wrapperText?: string;
      operation?: PublishOperation;
    },
  ) {
    const work = await this.store.getWork(principal.tenantId, input.workId);
    if (!work) throw new HubDomainError("WORK_NOT_FOUND", `Work ${input.workId} not found`, 404);
    const revId = input.revisionId ?? work.latestRevisionId;
    if (!revId) throw new HubDomainError("REVISION_NOT_FOUND", "Work has no frozen revision", 404);
    const revision = await this.store.getRevision(principal.tenantId, revId);
    if (!revision) throw new HubDomainError("REVISION_NOT_FOUND", `Revision ${revId} not found`, 404);

    const account = await this.store.getAccount(principal.tenantId, input.accountId);
    if (!account) {
      throw new HubDomainError("ACCOUNT_NOT_FOUND", `Account ${input.accountId} not found`, 404);
    }
    const expectedPlatform = platformFromContentType(input.contentType);
    if (account.platform !== expectedPlatform) {
      throw new HubDomainError(
        "PLATFORM_MISMATCH",
        `Account platform ${account.platform} does not match contentType ${input.contentType}`,
      );
    }

    const adapter = this.#connectors.get(input.contentType);
    const existingCap = await this.store.getCapability(
      principal.tenantId,
      account.id,
      input.contentType,
    );
    const cap =
      existingCap ??
      buildUnverifiedCapability(
        account.id,
        input.contentType,
        account.transport,
        "unverified",
        {},
        {},
        "No capability snapshot recorded yet",
      );

    const effectiveTitle = (input.title ?? revision.title).trim();
    const effectiveSummary = (input.summary ?? revision.summary).trim();
    const intent: PublicationIntent = {
      batchId: "preview",
      itemId: "preview",
      workId: work.id,
      revisionId: revision.id,
      variantId: "preview",
      account: {
        accountId: account.id,
        tenantId: account.tenantId,
        platform: account.platform,
        displayName: account.displayName,
        accountFingerprint: account.accountFingerprint,
        transport: account.transport,
        ...(account.edgeDeviceId ? { edgeDeviceId: account.edgeDeviceId } : {}),
      },
      contentType: input.contentType,
      operation: input.operation ?? (account.transport === "browser_edge" ? "prepare_local" : "save_draft"),
      title: effectiveTitle,
      summary: effectiveSummary,
      markdownBody: revision.markdownBody,
      htmlBody: revision.htmlBody,
      ...(input.wrapperText !== undefined ? { wrapperText: input.wrapperText } : {}),
      declarations: revision.declarations,
    };

    const validationReport = adapter
      ? adapter.validate(intent, cap)
      : {
          valid: true,
          errors: [],
          warnings: [`No automated adapter registered for ${input.contentType}; manual relay only`],
        };
    const compiled = adapter
      ? adapter.compile(intent)
      : {
          contentType: input.contentType,
          fields: { title: effectiveTitle, summary: effectiveSummary, body: revision.markdownBody },
          payloadSha256: canonicalSha256({ effectiveTitle, effectiveSummary, body: revision.markdownBody }),
        };

    // Toutiao cross-format semantic dedup check (toutiao.article <-> toutiao.micro_post).
    const similarityWarnings: VariantRecord["similarityWarnings"] = [];
    if (input.contentType === "toutiao.article" || input.contentType === "toutiao.micro_post") {
      const siblingType: PlatformContentType =
        input.contentType === "toutiao.article" ? "toutiao.micro_post" : "toutiao.article";
      const existingVariants = await this.store.listVariants(principal.tenantId, work.id);
      const currentText = `${effectiveTitle}\n${input.wrapperText ?? revision.markdownBody}`;
      for (const other of existingVariants) {
        if (other.accountId !== account.id || other.contentType !== siblingType) continue;
        const otherWrapper =
          typeof other.payload["wrapperText"] === "string" && other.payload["wrapperText"].trim()
            ? other.payload["wrapperText"]
            : "";
        const otherBody = otherWrapper || String(other.payload["bodyMarkdown"] ?? "");
        const otherText = `${String(other.payload["title"] ?? "")}\n${otherBody}`;
        const score = textShingleSimilarity(currentText, otherText);
        if (score >= TOUTIAO_SIMILARITY_BLOCK_THRESHOLD) {
          similarityWarnings.push({
            conflictingItemId: other.id,
            conflictingContentType: siblingType,
            similarity: Number(score.toFixed(3)),
            blocked: true,
            message: `High cross-format similarity (${(score * 100).toFixed(1)}%) between ${input.contentType} and ${siblingType} on the same Toutiao account; rewrite an independent short variant before batching.`,
          });
        }
      }
    }

    const previewHtml = renderSafeWhiteHtml(
      effectiveTitle,
      effectiveSummary,
      input.wrapperText ?? revision.markdownBody,
    );
    const variantSha256 = canonicalSha256({
      workId: work.id,
      revisionId: revision.id,
      accountId: account.id,
      contentType: input.contentType,
      payload: compiled.fields,
      capabilityPolicyHash: cap.capabilityPolicyHash,
    });

    const variant: VariantRecord = {
      id: `var-${randomUUID().slice(0, 12)}`,
      tenantId: principal.tenantId,
      workId: work.id,
      revisionId: revision.id,
      accountId: account.id,
      contentType: input.contentType,
      payload: compiled.fields,
      previewHtml,
      validationReport,
      similarityWarnings,
      variantSha256,
      createdBy: principal.userId,
      createdAt: new Date().toISOString(),
    };
    await this.store.saveVariant(variant);
    await this.#audit(principal, "variant.prepare", "variant", variant.id, {
      workId: work.id,
      accountId: account.id,
      contentType: input.contentType,
      variantSha256,
      blockedBySimilarity: similarityWarnings.some((w) => w.blocked),
    });
    return { variant, capability: cap };
  }

  async getVariant(principal: AuthenticatedPrincipal, variantId: string) {
    const variant = await this.store.getVariant(principal.tenantId, variantId);
    if (!variant) throw new HubDomainError("VARIANT_NOT_FOUND", `Variant ${variantId} not found`, 404);
    return { variant };
  }

  async createBatch(
    principal: AuthenticatedPrincipal,
    input: {
      workId: string;
      revisionId?: string;
      targets: Array<{
        variantId: string;
        operation: PublishOperation;
        scheduledAt?: string;
      }>;
    },
  ) {
    if (!input.targets || input.targets.length === 0) {
      throw new HubDomainError("INVALID_INPUT", "At least one target variant is required");
    }
    const work = await this.store.getWork(principal.tenantId, input.workId);
    if (!work) throw new HubDomainError("WORK_NOT_FOUND", `Work ${input.workId} not found`, 404);
    const revisionId = input.revisionId ?? work.latestRevisionId;
    if (!revisionId) throw new HubDomainError("REVISION_NOT_FOUND", "No revision available", 404);

    const now = new Date().toISOString();
    const batchId = `batch-${randomUUID().slice(0, 12)}`;
    const items: BatchItemRecord[] = [];
    const targetBasis: Array<Record<string, unknown>> = [];

    // Guard against same-batch Toutiao cross-format duplicate (article + micro_post on same account).
    const toutiaoByAccount = new Map<string, Set<PlatformContentType>>();

    for (const target of input.targets) {
      const variant = await this.store.getVariant(principal.tenantId, target.variantId);
      if (!variant || variant.workId !== work.id || variant.revisionId !== revisionId) {
        throw new HubDomainError(
          "VARIANT_MISMATCH",
          `Variant ${target.variantId} does not match work ${work.id} revision ${revisionId}`,
        );
      }
      if (variant.similarityWarnings.some((w) => w.blocked)) {
        throw new HubDomainError(
          "TOUTIAO_CROSS_FORMAT_DUPLICATE",
          `Variant ${variant.id} is blocked by Toutiao cross-format semantic deduplication`,
          409,
          { similarityWarnings: variant.similarityWarnings },
        );
      }
      if (variant.contentType === "toutiao.article" || variant.contentType === "toutiao.micro_post") {
        const set = toutiaoByAccount.get(variant.accountId) ?? new Set<PlatformContentType>();
        if (set.size > 0 && !set.has(variant.contentType)) {
          throw new HubDomainError(
            "TOUTIAO_CROSS_FORMAT_SAME_BATCH",
            "Cannot bundle toutiao.article and toutiao.micro_post for the same account in one batch by default",
            409,
          );
        }
        set.add(variant.contentType);
        toutiaoByAccount.set(variant.accountId, set);
      }

      const intentBasis = {
        tenantId: principal.tenantId,
        workId: work.id,
        revisionId,
        variantId: variant.id,
        variantSha256: variant.variantSha256,
        accountId: variant.accountId,
        contentType: variant.contentType,
        operation: target.operation,
        scheduledAt: target.scheduledAt ?? null,
      };
      const intentHash = canonicalSha256(intentBasis);
      targetBasis.push(intentBasis);
      items.push({
        id: `item-${randomUUID().slice(0, 12)}`,
        batchId,
        tenantId: principal.tenantId,
        variantId: variant.id,
        accountId: variant.accountId,
        contentType: variant.contentType,
        operation: target.operation,
        ...(target.scheduledAt ? { scheduledAt: target.scheduledAt } : {}),
        intentHash,
        state: "queued",
        consecutiveFailures: 0,
        evidence: [],
        updatedAt: now,
      });
    }

    const targetSetHash = canonicalSha256(targetBasis);
    const bindingHash = canonicalSha256({
      batchId,
      workId: work.id,
      revisionId,
      batchRevision: 1,
      targetSetHash,
    });

    const batch: BatchRecord = {
      id: batchId,
      tenantId: principal.tenantId,
      workId: work.id,
      revisionId,
      batchRevision: 1,
      phase: "composing",
      outcome: "none",
      targetSetHash,
      bindingHash,
      requestedBy: principal.userId,
      createdAt: now,
      updatedAt: now,
    };

    await this.store.createBatch(batch, items);
    await this.#audit(principal, "batch.create", "batch", batchId, {
      targetSetHash,
      bindingHash,
      itemCount: items.length,
    });
    return { batch, items };
  }

  async prepareBatch(principal: AuthenticatedPrincipal, batchId: string) {
    const batch = await this.store.getBatch(principal.tenantId, batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${batchId} not found`, 404);
    const items = await this.store.listBatchItems(principal.tenantId, batchId);

    const checks = [];
    for (const item of items) {
      const cap = await this.store.getCapability(principal.tenantId, item.accountId, item.contentType);
      const variant = await this.store.getVariant(principal.tenantId, item.variantId);
      const ready =
        Boolean(variant?.validationReport.valid) &&
        !variant?.similarityWarnings.some((w) => w.blocked) &&
        item.consecutiveFailures < CIRCUIT_BREAKER_THRESHOLD;
      checks.push({
        itemId: item.id,
        accountId: item.accountId,
        contentType: item.contentType,
        operation: item.operation,
        capabilityStatus: cap?.capabilityStatus ?? "unverified",
        canExecuteSideEffect:
          cap?.capabilityStatus === "verified" && cap.supportedOperations.includes(item.operation),
        readyForApproval: ready,
        blockers: [
          ...(variant?.validationReport.errors ?? []),
          ...(cap?.capabilityStatus !== "verified"
            ? [`CAPABILITY_UNVERIFIED:${item.contentType}`]
            : []),
        ],
      });
    }

    batch.phase = "preparing";
    batch.updatedAt = new Date().toISOString();
    await this.store.updateBatch(batch);
    await this.#audit(principal, "batch.prepare", "batch", batchId, {
      bindingHash: batch.bindingHash,
      checks,
    });
    return { batch, items, checks };
  }

  async requestApproval(principal: AuthenticatedPrincipal, batchId: string, note = "") {
    const batch = await this.store.getBatch(principal.tenantId, batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${batchId} not found`, 404);
    const items = await this.store.listBatchItems(principal.tenantId, batchId);
    if (items.length === 0) {
      throw new HubDomainError("EMPTY_BATCH", "Batch contains no items");
    }

    batch.phase = "awaiting_approval";
    batch.requestedBy = principal.userId;
    batch.updatedAt = new Date().toISOString();
    await this.store.updateBatch(batch);

    await this.#audit(principal, "batch.request_approval", "batch", batchId, {
      bindingHash: batch.bindingHash,
      targetSetHash: batch.targetSetHash,
      note,
    });
    return {
      batch,
      items,
      approvalSummary: {
        batchId: batch.id,
        bindingHash: batch.bindingHash,
        targetSetHash: batch.targetSetHash,
        requestedBy: batch.requestedBy,
        requiresDistinctApprover: !this.#allowSelfApprove,
      },
    };
  }

  async decideApproval(
    principal: AuthenticatedPrincipal,
    input: {
      batchId: string;
      expectedBindingHash: string;
      decision: "approved" | "rejected";
      note?: string;
    },
  ) {
    const batch = await this.store.getBatch(principal.tenantId, input.batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${input.batchId} not found`, 404);
    if (batch.bindingHash !== input.expectedBindingHash) {
      throw new HubDomainError(
        "STALE_APPROVAL",
        "Batch bindingHash changed since approval was requested; re-preview and re-request approval",
        409,
      );
    }
    if (!this.#allowSelfApprove && batch.requestedBy === principal.userId) {
      throw new HubDomainError(
        "SEPARATION_OF_DUTIES_VIOLATION",
        "Approver user_id must differ from the requester user_id",
        403,
      );
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
    const approvalId = `apr-${randomUUID().slice(0, 12)}`;
    const receiptBasis = {
      id: approvalId,
      batchId: batch.id,
      tenantId: principal.tenantId,
      bindingHash: batch.bindingHash,
      targetSetHash: batch.targetSetHash,
      requestedBy: batch.requestedBy,
      approverUserId: principal.userId,
      decision: input.decision,
      jti: principal.jti,
      expiresAt,
    };
    const receipt: ApprovalReceiptRecord = {
      id: approvalId,
      batchId: batch.id,
      tenantId: principal.tenantId,
      bindingHash: batch.bindingHash,
      targetSetHash: batch.targetSetHash,
      requestedBy: batch.requestedBy,
      approverUserId: principal.userId,
      decision: input.decision,
      note: (input.note ?? "").trim(),
      jti: principal.jti,
      receiptSha256: canonicalSha256(receiptBasis),
      expiresAt,
      createdAt: now.toISOString(),
    };
    await this.store.saveApprovalReceipt(receipt);

    if (input.decision === "rejected") {
      batch.phase = "terminal";
      batch.outcome = "cancelled";
      batch.updatedAt = now.toISOString();
      await this.store.updateBatch(batch);
    }

    await this.#audit(principal, `batch.approval.${input.decision}`, "approval", approvalId, {
      batchId: batch.id,
      bindingHash: batch.bindingHash,
      receiptSha256: receipt.receiptSha256,
    });
    return { receipt, batch };
  }

  /**
   * Executes an approved batch using ONLY the frozen bindingHash, single-use
   * approvalId, and idempotencyKey. NEVER accepts free-form text or confirmed=true.
   */
  async submitBatch(
    principal: AuthenticatedPrincipal,
    input: {
      batchId: string;
      approvalId: string;
      expectedBindingHash: string;
      idempotencyKey: string;
    },
  ) {
    const idempotencyKey = input.idempotencyKey.trim();
    if (!idempotencyKey) {
      throw new HubDomainError("IDEMPOTENCY_KEY_REQUIRED", "idempotencyKey is required");
    }

    const requestHash = canonicalSha256({
      batchId: input.batchId,
      approvalId: input.approvalId,
      expectedBindingHash: input.expectedBindingHash,
    });
    const existingIdem = await this.store.getIdempotency(principal.tenantId, idempotencyKey);
    if (existingIdem) {
      if (existingIdem.requestHash !== requestHash) {
        throw new HubDomainError(
          "IDEMPOTENCY_KEY_CONFLICT",
          "idempotencyKey was already used for a different submit request",
          409,
        );
      }
      return { ...existingIdem.response, idempotentReplay: true };
    }

    const batch = await this.store.getBatch(principal.tenantId, input.batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${input.batchId} not found`, 404);
    if (batch.bindingHash !== input.expectedBindingHash) {
      throw new HubDomainError(
        "STALE_APPROVAL",
        "Batch bindingHash does not match expectedBindingHash; approval invalidated",
        409,
      );
    }

    const consumed = await this.store.consumeApprovalReceipt(
      principal.tenantId,
      input.approvalId,
      input.expectedBindingHash,
      idempotencyKey,
    );
    if (!consumed.ok) {
      throw new HubDomainError(consumed.reason, `Approval cannot be consumed: ${consumed.reason}`, 409);
    }

    const items = await this.store.listBatchItems(principal.tenantId, batch.id);
    const revision = await this.store.getRevision(principal.tenantId, batch.revisionId);
    if (!revision) {
      throw new HubDomainError("REVISION_NOT_FOUND", `Revision ${batch.revisionId} missing`, 404);
    }

    batch.phase = "dispatching";
    batch.updatedAt = new Date().toISOString();
    await this.store.updateBatch(batch);

    const itemResults: Array<Record<string, unknown>> = [];
    for (const item of items) {
      if (item.state === "unknown") {
        itemResults.push({
          itemId: item.id,
          state: "unknown",
          reasonCode: "RECONCILE_REQUIRED_BEFORE_SUBMIT",
          message: "Previous external outcome is unknown; call publisher.items.reconcile first",
        });
        continue;
      }
      if (item.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        item.state = "blocked";
        item.lastFailureReason = "Circuit breaker open after 3 consecutive failures";
        item.updatedAt = new Date().toISOString();
        await this.store.updateBatchItem(item);
        itemResults.push({
          itemId: item.id,
          state: "blocked",
          reasonCode: "CIRCUIT_BREAKER_OPEN",
          message: item.lastFailureReason,
        });
        continue;
      }

      const account = await this.store.getAccount(principal.tenantId, item.accountId);
      const variant = await this.store.getVariant(principal.tenantId, item.variantId);
      const cap = await this.store.getCapability(principal.tenantId, item.accountId, item.contentType);
      const adapter = this.#connectors.get(item.contentType);

      if (!account || !variant || !adapter) {
        item.state = "failed";
        item.consecutiveFailures += 1;
        item.lastFailureStage = "resolve";
        item.lastFailureReason = "CONNECTOR_NOT_READY";
        item.updatedAt = new Date().toISOString();
        await this.store.updateBatchItem(item);
        itemResults.push({
          itemId: item.id,
          state: item.state,
          reasonCode: "CONNECTOR_NOT_READY",
          message: `Connector not available for ${item.contentType}`,
        });
        continue;
      }

      // Fail-closed gate: official API / publish_now requires verified capability snapshot.
      const capVerified =
        cap?.capabilityStatus === "verified" && cap.supportedOperations.includes(item.operation);
      const allowEdgeLocalPrepare =
        account.transport === "browser_edge" &&
        item.operation === "prepare_local" &&
        Boolean(account.edgeDeviceId);

      if (!capVerified && !allowEdgeLocalPrepare) {
        item.state = "failed";
        item.consecutiveFailures += 1;
        item.lastFailureStage = "capability_gate";
        item.lastFailureReason = `CAPABILITY_UNVERIFIED: ${item.contentType} (${item.operation}) is unverified pending P0 live account probe`;
        item.updatedAt = new Date().toISOString();
        await this.store.updateBatchItem(item);
        itemResults.push({
          itemId: item.id,
          state: item.state,
          reasonCode: "CAPABILITY_UNVERIFIED",
          message: item.lastFailureReason,
        });
        continue;
      }

      const storedCreds = await this.store.getCredentials(principal.tenantId, account.id);
      const decryptedCreds = storedCreds
        ? this.#vault.decryptJson(storedCreds.blob, `${principal.tenantId}:${account.id}`)
        : undefined;

      const intent: PublicationIntent = {
        batchId: batch.id,
        itemId: item.id,
        workId: batch.workId,
        revisionId: batch.revisionId,
        variantId: variant.id,
        account: {
          accountId: account.id,
          tenantId: account.tenantId,
          platform: account.platform,
          displayName: account.displayName,
          accountFingerprint: account.accountFingerprint,
          transport: account.transport,
          ...(account.edgeDeviceId ? { edgeDeviceId: account.edgeDeviceId } : {}),
        },
        contentType: item.contentType,
        operation: item.operation,
        title: String(variant.payload["title"] ?? revision.title),
        summary: String(variant.payload["summary"] ?? revision.summary),
        markdownBody: revision.markdownBody,
        htmlBody: revision.htmlBody,
        ...(typeof variant.payload["wrapperText"] === "string"
          ? { wrapperText: variant.payload["wrapperText"] }
          : {}),
        declarations: revision.declarations,
        ...(item.scheduledAt ? { scheduledAt: item.scheduledAt } : {}),
      };

      const compiled = adapter.compile(intent);
      const submitRes = await adapter.submit(compiled, intent, {
        tenantId: principal.tenantId,
        idempotencyKey: `${idempotencyKey}:${item.id}`,
        approvalId: consumed.receipt.id,
        bindingHash: batch.bindingHash,
        ...(decryptedCreds ? { credentials: decryptedCreds } : {}),
        fetchFn: this.#fetchFn,
        ...(account.edgeDeviceId
          ? {
              enqueueEdgeJob: async (payload: Record<string, unknown>) => {
                const jobId = `ejob-${randomUUID().slice(0, 12)}`;
                const ts = new Date().toISOString();
                await this.store.createEdgeJob({
                  id: jobId,
                  tenantId: principal.tenantId,
                  deviceId: account.edgeDeviceId!,
                  batchId: batch.id,
                  itemId: item.id,
                  approvalId: consumed.receipt.id,
                  bindingHash: batch.bindingHash,
                  payload,
                  status: "queued",
                  createdAt: ts,
                  updatedAt: ts,
                });
                return { edgeJobId: jobId };
              },
            }
          : {}),
      });

      item.state = submitRes.itemState;
      if (submitRes.outcome === "permanent_error" || submitRes.outcome === "retryable_error") {
        item.consecutiveFailures += 1;
        item.lastFailureStage = "submit";
        item.lastFailureReason = `${submitRes.reasonCode}: ${submitRes.message}`;
        if (item.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
          item.state = "blocked";
        }
      } else {
        item.consecutiveFailures = 0;
        delete item.lastFailureStage;
        delete item.lastFailureReason;
      }
      if (submitRes.remoteRef) item.remoteRef = submitRes.remoteRef;
      if (submitRes.evidence) {
        item.evidence.push({ ...submitRes.evidence, at: new Date().toISOString() });
      }
      item.updatedAt = new Date().toISOString();
      await this.store.updateBatchItem(item);

      itemResults.push({
        itemId: item.id,
        state: item.state,
        outcome: submitRes.outcome,
        reasonCode: submitRes.reasonCode,
        message: submitRes.message,
        ...(submitRes.remoteRef ? { remoteRef: submitRes.remoteRef } : {}),
      });
    }

    const derived = deriveBatchOutcome(items);
    batch.phase = derived.phase;
    batch.outcome = derived.outcome;
    batch.updatedAt = new Date().toISOString();
    await this.store.updateBatch(batch);

    const response = {
      batch,
      approvalId: consumed.receipt.id,
      itemResults,
    };
    await this.store.saveIdempotency({
      tenantId: principal.tenantId,
      idempotencyKey,
      operation: "batches.submit",
      requestHash,
      response,
      createdAt: new Date().toISOString(),
    });
    await this.#audit(principal, "batch.submit", "batch", batch.id, {
      approvalId: consumed.receipt.id,
      idempotencyKey,
      phase: batch.phase,
      outcome: batch.outcome,
      itemResults,
    });
    return response;
  }

  async getBatch(principal: AuthenticatedPrincipal, batchId: string) {
    const batch = await this.store.getBatch(principal.tenantId, batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${batchId} not found`, 404);
    const items = await this.store.listBatchItems(principal.tenantId, batchId);
    const approvals = await this.store.listApprovalReceipts(principal.tenantId, batchId);
    return { batch, items, approvals };
  }

  async reconcileItem(principal: AuthenticatedPrincipal, itemId: string, observedRemoteRef?: RemoteRef) {
    const item = await this.store.getBatchItem(principal.tenantId, itemId);
    if (!item) throw new HubDomainError("ITEM_NOT_FOUND", `Item ${itemId} not found`, 404);
    const batch = await this.store.getBatch(principal.tenantId, item.batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${item.batchId} not found`, 404);
    const account = await this.store.getAccount(principal.tenantId, item.accountId);
    const variant = await this.store.getVariant(principal.tenantId, item.variantId);
    const revision = await this.store.getRevision(principal.tenantId, batch.revisionId);
    const adapter = this.#connectors.get(item.contentType);
    if (!account || !variant || !revision || !adapter) {
      throw new HubDomainError("CONNECTOR_NOT_READY", `Cannot reconcile ${item.contentType}`);
    }

    const mergedRemote: RemoteRef | undefined = observedRemoteRef
      ? { ...(item.remoteRef ?? {}), ...observedRemoteRef }
      : item.remoteRef;
    const storedCreds = await this.store.getCredentials(principal.tenantId, account.id);
    const decryptedCreds = storedCreds
      ? this.#vault.decryptJson(storedCreds.blob, `${principal.tenantId}:${account.id}`)
      : undefined;

    const intent: PublicationIntent = {
      batchId: batch.id,
      itemId: item.id,
      workId: batch.workId,
      revisionId: batch.revisionId,
      variantId: variant.id,
      account: {
        accountId: account.id,
        tenantId: account.tenantId,
        platform: account.platform,
        displayName: account.displayName,
        accountFingerprint: account.accountFingerprint,
        transport: account.transport,
      },
      contentType: item.contentType,
      operation: item.operation,
      title: revision.title,
      summary: revision.summary,
      markdownBody: revision.markdownBody,
      htmlBody: revision.htmlBody,
      declarations: revision.declarations,
    };

    const res = await adapter.reconcile(mergedRemote, intent, {
      tenantId: principal.tenantId,
      idempotencyKey: `reconcile-${item.id}-${Date.now()}`,
      approvalId: "reconcile",
      bindingHash: batch.bindingHash,
      ...(decryptedCreds ? { credentials: decryptedCreds } : {}),
      fetchFn: this.#fetchFn,
    });

    item.state = res.itemState;
    if (res.remoteRef) item.remoteRef = res.remoteRef;
    if (res.evidence) item.evidence.push({ ...res.evidence, reconciledAt: new Date().toISOString() });
    item.reconciledAt = new Date().toISOString();
    item.updatedAt = item.reconciledAt;
    await this.store.updateBatchItem(item);

    const allItems = await this.store.listBatchItems(principal.tenantId, batch.id);
    const derived = deriveBatchOutcome(allItems);
    batch.phase = derived.phase;
    batch.outcome = derived.outcome;
    batch.updatedAt = item.updatedAt;
    await this.store.updateBatch(batch);

    await this.#audit(principal, "item.reconcile", "item", item.id, {
      state: item.state,
      reasonCode: res.reasonCode,
    });
    return { item, batch, result: res };
  }

  async retryItem(principal: AuthenticatedPrincipal, itemId: string) {
    const item = await this.store.getBatchItem(principal.tenantId, itemId);
    if (!item) throw new HubDomainError("ITEM_NOT_FOUND", `Item ${itemId} not found`, 404);
    if (item.state === "unknown") {
      throw new HubDomainError(
        "RECONCILE_REQUIRED",
        "Item state is unknown; reconcile before retrying to avoid duplicate external posts",
        409,
      );
    }
    if (item.state === "blocked" || item.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
      throw new HubDomainError(
        "CIRCUIT_BREAKER_OPEN",
        "Item tripped the 3-failure circuit breaker; re-verify account/capability before creating a new batch",
        409,
      );
    }
    if (item.state === "published" || item.state === "submitted") {
      throw new HubDomainError(
        "ALREADY_DISPATCHED",
        `Item is already ${item.state} and cannot be blindly retried`,
        409,
      );
    }
    item.state = "retry_wait";
    item.updatedAt = new Date().toISOString();
    await this.store.updateBatchItem(item);
    await this.#audit(principal, "item.retry_queued", "item", item.id, {
      previousFailures: item.consecutiveFailures,
    });
    return { item };
  }

  async resumeAction(principal: AuthenticatedPrincipal, itemId: string, resolutionNote: string) {
    const item = await this.store.getBatchItem(principal.tenantId, itemId);
    if (!item) throw new HubDomainError("ITEM_NOT_FOUND", `Item ${itemId} not found`, 404);
    if (item.state !== "action_required") {
      throw new HubDomainError("NOT_ACTION_REQUIRED", `Item ${itemId} is in state ${item.state}`, 409);
    }
    item.state = "queued";
    item.evidence.push({ actionResumedBy: principal.userId, note: resolutionNote, at: new Date().toISOString() });
    item.updatedAt = new Date().toISOString();
    await this.store.updateBatchItem(item);
    await this.#audit(principal, "action.resume", "item", item.id, { resolutionNote });
    return { item };
  }

  async cancelBatch(principal: AuthenticatedPrincipal, batchId: string) {
    const batch = await this.store.getBatch(principal.tenantId, batchId);
    if (!batch) throw new HubDomainError("BATCH_NOT_FOUND", `Batch ${batchId} not found`, 404);
    const items = await this.store.listBatchItems(principal.tenantId, batchId);
    const cancelledItems: string[] = [];
    const preservedItems: Array<{ itemId: string; state: string }> = [];

    for (const item of items) {
      if (item.state === "queued" || item.state === "validating" || item.state === "retry_wait") {
        item.state = "cancelled";
        item.updatedAt = new Date().toISOString();
        await this.store.updateBatchItem(item);
        cancelledItems.push(item.id);
      } else {
        preservedItems.push({ itemId: item.id, state: item.state });
      }
    }

    const derived = deriveBatchOutcome(items);
    batch.phase = derived.phase;
    batch.outcome = derived.outcome;
    batch.updatedAt = new Date().toISOString();
    await this.store.updateBatch(batch);

    await this.#audit(principal, "batch.cancel", "batch", batch.id, {
      cancelledItems,
      preservedItems,
    });
    return { batch, cancelledItems, preservedItems };
  }

  // ===== Edge Device Pairing & Job Dispatch =====

  async createEdgePairingCode(principal: AuthenticatedPrincipal, displayName: string) {
    const rawCode = `cpub-pair-${randomBytes(18).toString("base64url")}`;
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await this.store.saveEdgePairingCode({
      codeSha256: sha256Hex(rawCode),
      tenantId: principal.tenantId,
      ownerUserId: principal.userId,
      displayName: displayName.trim() || "Local Edge Browser",
      expiresAt,
    });
    await this.#audit(principal, "edge.pairing_code_created", "edge", principal.tenantId, {
      displayName,
      expiresAt,
    });
    return { pairingCode: rawCode, expiresAt };
  }

  async redeemEdgePairingCode(input: {
    pairingCode: string;
    deviceFingerprint: string;
    extensionVersion?: string;
    supportedPlatforms?: PlatformId[];
  }) {
    const consumed = await this.store.consumeEdgePairingCode(sha256Hex(input.pairingCode.trim()));
    if (!consumed) {
      throw new HubDomainError("INVALID_PAIRING_CODE", "Pairing code is invalid, expired, or already used", 401);
    }
    const rawToken = `cpub-edge-${randomBytes(32).toString("base64url")}`;
    const now = new Date().toISOString();
    const device: EdgeDeviceRecord = {
      id: `edge-${randomUUID().slice(0, 12)}`,
      tenantId: consumed.tenantId,
      ownerUserId: consumed.ownerUserId,
      displayName: consumed.displayName,
      deviceFingerprint: input.deviceFingerprint.trim(),
      extensionVersion: input.extensionVersion ?? "0.2.0",
      supportedPlatforms: input.supportedPlatforms ?? ["toutiao"],
      tokenSha256: sha256Hex(rawToken),
      status: "online",
      lastSeenAt: now,
      createdAt: now,
    };
    await this.store.saveEdgeDevice(device);
    return {
      deviceId: device.id,
      tenantId: device.tenantId,
      deviceToken: rawToken,
    };
  }

  async authenticateEdgeDevice(rawToken: string): Promise<EdgeDeviceRecord | null> {
    const device = await this.store.getEdgeDeviceByTokenHash(sha256Hex(rawToken.trim()));
    if (!device) return null;
    await this.store.touchEdgeDevice(device.id, "online");
    return device;
  }

  async claimEdgeJobs(device: EdgeDeviceRecord) {
    const jobs = await this.store.claimQueuedEdgeJobs(device.id, 120);
    return { jobs };
  }

  async reportEdgeJobResult(
    device: EdgeDeviceRecord,
    jobId: string,
    input: {
      status: "prepared_local" | "action_required" | "failed" | "completed";
      readbackMatched?: boolean;
      reasonCode?: string;
      message?: string;
      remoteRef?: RemoteRef;
    },
  ) {
    const job = await this.store.getEdgeJob(device.id, jobId);
    if (!job) throw new HubDomainError("EDGE_JOB_NOT_FOUND", `Edge job ${jobId} not found`, 404);
    const now = new Date().toISOString();
    job.status = input.status;
    job.result = {
      readbackMatched: Boolean(input.readbackMatched),
      reasonCode: input.reasonCode ?? input.status,
      message: input.message ?? "",
      ...(input.remoteRef ? { remoteRef: input.remoteRef } : {}),
      reportedAt: now,
    };
    job.updatedAt = now;
    await this.store.updateEdgeJob(job);

    const item = await this.store.getBatchItem(device.tenantId, job.itemId);
    if (item) {
      if (input.status === "action_required") {
        item.state = "action_required";
      } else if (input.status === "failed" || input.readbackMatched === false) {
        item.state = "failed";
        item.consecutiveFailures += 1;
        item.lastFailureStage = "edge_readback";
        item.lastFailureReason = input.message ?? "Edge readback verification failed";
        if (item.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) item.state = "blocked";
      } else if (
        input.status === "completed" &&
        item.operation !== "prepare_local" &&
        input.readbackMatched === true &&
        isAllowedPlatformEvidenceUrl(item.contentType, input.remoteRef?.articleUrl ?? input.remoteRef?.remoteUrl)
      ) {
        // P1-2 fix: prepare_local can NEVER escalate to published, and published requires
        // verified readback plus an official HTTPS platform URL matching the target channel.
        item.state = "published";
      } else {
        item.state = "prepared_local";
      }
      if (input.remoteRef) item.remoteRef = { ...(item.remoteRef ?? {}), ...input.remoteRef };
      item.evidence.push({ edgeDeviceId: device.id, ...job.result });
      item.updatedAt = now;
      await this.store.updateBatchItem(item);

      const batch = await this.store.getBatch(device.tenantId, item.batchId);
      if (batch) {
        const allItems = await this.store.listBatchItems(device.tenantId, batch.id);
        const derived = deriveBatchOutcome(allItems);
        batch.phase = derived.phase;
        batch.outcome = derived.outcome;
        batch.updatedAt = now;
        await this.store.updateBatch(batch);
      }
    }
    return { job };
  }
}
