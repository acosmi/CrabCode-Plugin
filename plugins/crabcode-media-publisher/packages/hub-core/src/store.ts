import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import type {
  AccountRecord,
  ApprovalReceiptRecord,
  AuditEventRecord,
  BatchItemRecord,
  BatchRecord,
  EdgeDeviceRecord,
  EdgeJobRecord,
  EdgePairingCodeRecord,
  IdempotencyRecord,
  OidcStateRecord,
  RevisionRecord,
  StoredCapability,
  StoredCredentialsRecord,
  VariantRecord,
  WebSessionRecord,
  WorkRecord,
} from "./types.ts";
import type { PlatformContentType } from "../../connector-sdk/src/types.ts";

export interface HubStore {
  checkReady(): Promise<{ ok: boolean; migrationVersion?: string; error?: string }>;
  close(): Promise<void>;

  createWorkWithRevision(work: WorkRecord, revision: RevisionRecord): Promise<void>;
  listWorks(tenantId: string): Promise<WorkRecord[]>;
  getWork(tenantId: string, workId: string): Promise<WorkRecord | null>;
  getRevision(tenantId: string, revisionId: string): Promise<RevisionRecord | null>;
  listRevisions(tenantId: string, workId: string): Promise<RevisionRecord[]>;

  upsertAccount(account: AccountRecord, credentials?: StoredCredentialsRecord): Promise<void>;
  listAccounts(tenantId: string): Promise<AccountRecord[]>;
  getAccount(tenantId: string, accountId: string): Promise<AccountRecord | null>;
  getCredentials(tenantId: string, accountId: string): Promise<StoredCredentialsRecord | null>;

  upsertCapability(cap: StoredCapability): Promise<void>;
  getCapability(
    tenantId: string,
    accountId: string,
    contentType: PlatformContentType,
  ): Promise<StoredCapability | null>;
  listCapabilities(tenantId: string, accountId?: string): Promise<StoredCapability[]>;

  saveVariant(variant: VariantRecord): Promise<void>;
  getVariant(tenantId: string, variantId: string): Promise<VariantRecord | null>;
  listVariants(tenantId: string, workId?: string): Promise<VariantRecord[]>;

  createBatch(batch: BatchRecord, items: BatchItemRecord[]): Promise<void>;
  updateBatch(batch: BatchRecord): Promise<void>;
  getBatch(tenantId: string, batchId: string): Promise<BatchRecord | null>;
  listBatches(tenantId: string): Promise<BatchRecord[]>;
  listBatchItems(tenantId: string, batchId: string): Promise<BatchItemRecord[]>;
  getBatchItem(tenantId: string, itemId: string): Promise<BatchItemRecord | null>;
  updateBatchItem(item: BatchItemRecord): Promise<void>;
  listItemsByAccount(tenantId: string, accountId: string): Promise<BatchItemRecord[]>;

  saveApprovalReceipt(receipt: ApprovalReceiptRecord): Promise<void>;
  getApprovalReceipt(tenantId: string, approvalId: string): Promise<ApprovalReceiptRecord | null>;
  listApprovalReceipts(tenantId: string, batchId: string): Promise<ApprovalReceiptRecord[]>;
  consumeApprovalReceipt(
    tenantId: string,
    approvalId: string,
    expectedBindingHash: string,
    idempotencyKey: string,
  ): Promise<{ ok: true; receipt: ApprovalReceiptRecord } | { ok: false; reason: string }>;

  getIdempotency(tenantId: string, key: string): Promise<IdempotencyRecord | null>;
  saveIdempotency(record: IdempotencyRecord): Promise<void>;

  saveEdgePairingCode(record: EdgePairingCodeRecord): Promise<void>;
  consumeEdgePairingCode(codeSha256: string): Promise<EdgePairingCodeRecord | null>;
  saveEdgeDevice(device: EdgeDeviceRecord): Promise<void>;
  getEdgeDeviceByTokenHash(tokenSha256: string): Promise<EdgeDeviceRecord | null>;
  listEdgeDevices(tenantId: string): Promise<EdgeDeviceRecord[]>;
  touchEdgeDevice(deviceId: string, status: EdgeDeviceRecord["status"]): Promise<void>;

  createEdgeJob(job: EdgeJobRecord): Promise<void>;
  claimQueuedEdgeJobs(deviceId: string, leaseSeconds: number): Promise<EdgeJobRecord[]>;
  getEdgeJob(deviceId: string, jobId: string): Promise<EdgeJobRecord | null>;
  updateEdgeJob(job: EdgeJobRecord): Promise<void>;

  getLastAuditHash(tenantId: string): Promise<string>;
  appendAuditEvent(event: AuditEventRecord): Promise<void>;
  listAuditEvents(tenantId: string, limit?: number): Promise<AuditEventRecord[]>;

  saveWebSession(session: WebSessionRecord): Promise<void>;
  getWebSession(sessionSha256: string): Promise<WebSessionRecord | null>;
  deleteWebSession(sessionSha256: string): Promise<void>;

  saveOidcState(state: OidcStateRecord): Promise<void>;
  consumeOidcState(stateSha256: string): Promise<OidcStateRecord | null>;
}

const GENESIS_AUDIT_HASH = "0".repeat(64);

function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return typeof v === "string" ? v : new Date().toISOString();
}

/**
 * Production PostgreSQL store using pure-JS `pg` with Pool max capped at 10
 * (per DECISION 3 to protect shared `acosmi-pg` max_connections budget).
 */
export class PostgresHubStore implements HubStore {
  readonly #pool: Pool;

  constructor(databaseUrl: string, poolMax = 10) {
    this.#pool = new Pool({
      connectionString: databaseUrl,
      max: Math.min(Math.max(poolMax, 2), 10),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }

  async migrateFromFile(sqlFilePath: string): Promise<void> {
    const sql = await readFile(sqlFilePath, "utf8");
    await this.#pool.query(sql);
  }

  async checkReady(): Promise<{ ok: boolean; migrationVersion?: string; error?: string }> {
    try {
      const res = await this.#pool.query(
        "SELECT version FROM schema_migrations ORDER BY applied_at DESC LIMIT 1",
      );
      const version = res.rows[0]?.version as string | undefined;
      return { ok: Boolean(version), ...(version ? { migrationVersion: version } : {}) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async createWorkWithRevision(work: WorkRecord, revision: RevisionRecord): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO works (id, tenant_id, owner_user_id, title, source_kind, source_package_id, source_package_hash, latest_revision_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, latest_revision_id=EXCLUDED.latest_revision_id, updated_at=EXCLUDED.updated_at`,
        [
          work.id,
          work.tenantId,
          work.ownerUserId,
          work.title,
          work.sourceKind,
          work.sourcePackageId ?? null,
          work.sourcePackageHash ?? null,
          work.latestRevisionId ?? revision.id,
          work.createdAt,
          work.updatedAt,
        ],
      );
      await client.query(
        `INSERT INTO content_revisions (id, work_id, tenant_id, revision_number, title, summary, markdown_body, html_body, assets_json, declarations_json, content_sha256, frozen, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14)`,
        [
          revision.id,
          revision.workId,
          revision.tenantId,
          revision.revisionNumber,
          revision.title,
          revision.summary,
          revision.markdownBody,
          revision.htmlBody,
          JSON.stringify(revision.assets),
          JSON.stringify(revision.declarations),
          revision.contentSha256,
          revision.frozen,
          revision.createdBy,
          revision.createdAt,
        ],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listWorks(tenantId: string): Promise<WorkRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM works WHERE tenant_id = $1 ORDER BY updated_at DESC LIMIT 100",
      [tenantId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      ownerUserId: r.owner_user_id,
      title: r.title,
      sourceKind: r.source_kind,
      ...(r.source_package_id ? { sourcePackageId: r.source_package_id } : {}),
      ...(r.source_package_hash ? { sourcePackageHash: r.source_package_hash } : {}),
      ...(r.latest_revision_id ? { latestRevisionId: r.latest_revision_id } : {}),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    }));
  }

  async getWork(tenantId: string, workId: string): Promise<WorkRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM works WHERE tenant_id = $1 AND id = $2",
      [tenantId, workId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      ownerUserId: r.owner_user_id,
      title: r.title,
      sourceKind: r.source_kind,
      ...(r.source_package_id ? { sourcePackageId: r.source_package_id } : {}),
      ...(r.source_package_hash ? { sourcePackageHash: r.source_package_hash } : {}),
      ...(r.latest_revision_id ? { latestRevisionId: r.latest_revision_id } : {}),
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  async getRevision(tenantId: string, revisionId: string): Promise<RevisionRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM content_revisions WHERE tenant_id = $1 AND id = $2",
      [tenantId, revisionId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      workId: r.work_id,
      tenantId: r.tenant_id,
      revisionNumber: Number(r.revision_number),
      title: r.title,
      summary: r.summary,
      markdownBody: r.markdown_body,
      htmlBody: r.html_body,
      assets: r.assets_json ?? [],
      declarations: r.declarations_json ?? {},
      contentSha256: r.content_sha256,
      frozen: Boolean(r.frozen),
      createdBy: r.created_by,
      createdAt: iso(r.created_at),
    };
  }

  async listRevisions(tenantId: string, workId: string): Promise<RevisionRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM content_revisions WHERE tenant_id = $1 AND work_id = $2 ORDER BY revision_number DESC",
      [tenantId, workId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      workId: r.work_id,
      tenantId: r.tenant_id,
      revisionNumber: Number(r.revision_number),
      title: r.title,
      summary: r.summary,
      markdownBody: r.markdown_body,
      htmlBody: r.html_body,
      assets: r.assets_json ?? [],
      declarations: r.declarations_json ?? {},
      contentSha256: r.content_sha256,
      frozen: Boolean(r.frozen),
      createdBy: r.created_by,
      createdAt: iso(r.created_at),
    }));
  }

  async upsertAccount(account: AccountRecord, credentials?: StoredCredentialsRecord): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO accounts (id, tenant_id, platform, display_name, account_fingerprint, transport, edge_device_id, status, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (tenant_id, platform, account_fingerprint)
         DO UPDATE SET display_name=EXCLUDED.display_name, transport=EXCLUDED.transport, edge_device_id=EXCLUDED.edge_device_id, status=EXCLUDED.status, updated_at=EXCLUDED.updated_at`,
        [
          account.id,
          account.tenantId,
          account.platform,
          account.displayName,
          account.accountFingerprint,
          account.transport,
          account.edgeDeviceId ?? null,
          account.status,
          account.createdBy,
          account.createdAt,
          account.updatedAt,
        ],
      );
      if (credentials) {
        await client.query(
          `INSERT INTO connector_credentials (account_id, tenant_id, key_version, ciphertext_b64, iv_b64, auth_tag_b64, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (account_id)
           DO UPDATE SET key_version=EXCLUDED.key_version, ciphertext_b64=EXCLUDED.ciphertext_b64, iv_b64=EXCLUDED.iv_b64, auth_tag_b64=EXCLUDED.auth_tag_b64, updated_at=EXCLUDED.updated_at`,
          [
            credentials.accountId,
            credentials.tenantId,
            credentials.blob.keyVersion,
            credentials.blob.ciphertextB64,
            credentials.blob.ivB64,
            credentials.blob.authTagB64,
            credentials.updatedAt,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listAccounts(tenantId: string): Promise<AccountRecord[]> {
    const res = await this.#pool.query(
      `SELECT a.*, (c.account_id IS NOT NULL) AS has_creds
       FROM accounts a
       LEFT JOIN connector_credentials c ON c.account_id = a.id
       WHERE a.tenant_id = $1
       ORDER BY a.updated_at DESC`,
      [tenantId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      platform: r.platform,
      displayName: r.display_name,
      accountFingerprint: r.account_fingerprint,
      transport: r.transport,
      ...(r.edge_device_id ? { edgeDeviceId: r.edge_device_id } : {}),
      status: r.status,
      hasCredentials: Boolean(r.has_creds),
      createdBy: r.created_by,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    }));
  }

  async getAccount(tenantId: string, accountId: string): Promise<AccountRecord | null> {
    const res = await this.#pool.query(
      `SELECT a.*, (c.account_id IS NOT NULL) AS has_creds
       FROM accounts a
       LEFT JOIN connector_credentials c ON c.account_id = a.id
       WHERE a.tenant_id = $1 AND a.id = $2`,
      [tenantId, accountId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      tenantId: r.tenant_id,
      platform: r.platform,
      displayName: r.display_name,
      accountFingerprint: r.account_fingerprint,
      transport: r.transport,
      ...(r.edge_device_id ? { edgeDeviceId: r.edge_device_id } : {}),
      status: r.status,
      hasCredentials: Boolean(r.has_creds),
      createdBy: r.created_by,
      createdAt: iso(r.created_at),
      updatedAt: iso(r.updated_at),
    };
  }

  async getCredentials(tenantId: string, accountId: string): Promise<StoredCredentialsRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM connector_credentials WHERE tenant_id = $1 AND account_id = $2",
      [tenantId, accountId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      accountId: r.account_id,
      tenantId: r.tenant_id,
      blob: {
        keyVersion: r.key_version,
        ciphertextB64: r.ciphertext_b64,
        ivB64: r.iv_b64,
        authTagB64: r.auth_tag_b64,
      },
      updatedAt: iso(r.updated_at),
    };
  }

  async upsertCapability(cap: StoredCapability): Promise<void> {
    await this.#pool.query(
      `INSERT INTO capability_snapshots (id, tenant_id, account_id, content_type, capability_status, transport, supported_operations_json, draft_semantics, requires_user_presence, supports_provider_idempotency, supports_status_query, field_rules_json, media_rules_json, evidence_summary, capability_policy_hash, checked_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16,$17)
       ON CONFLICT (account_id, content_type)
       DO UPDATE SET capability_status=EXCLUDED.capability_status, transport=EXCLUDED.transport, supported_operations_json=EXCLUDED.supported_operations_json, draft_semantics=EXCLUDED.draft_semantics, requires_user_presence=EXCLUDED.requires_user_presence, supports_provider_idempotency=EXCLUDED.supports_provider_idempotency, supports_status_query=EXCLUDED.supports_status_query, field_rules_json=EXCLUDED.field_rules_json, media_rules_json=EXCLUDED.media_rules_json, evidence_summary=EXCLUDED.evidence_summary, capability_policy_hash=EXCLUDED.capability_policy_hash, checked_at=EXCLUDED.checked_at, expires_at=EXCLUDED.expires_at`,
      [
        cap.id,
        cap.tenantId,
        cap.accountId,
        cap.contentType,
        cap.capabilityStatus,
        cap.transport,
        JSON.stringify(cap.supportedOperations),
        cap.draftSemantics,
        cap.requiresUserPresence,
        cap.supportsProviderIdempotency,
        cap.supportsStatusQuery,
        JSON.stringify(cap.fieldRules),
        JSON.stringify(cap.mediaRules),
        cap.evidenceSummary ?? null,
        cap.capabilityPolicyHash,
        cap.checkedAt,
        cap.expiresAt,
      ],
    );
  }

  async getCapability(
    tenantId: string,
    accountId: string,
    contentType: PlatformContentType,
  ): Promise<StoredCapability | null> {
    const res = await this.#pool.query(
      "SELECT * FROM capability_snapshots WHERE tenant_id = $1 AND account_id = $2 AND content_type = $3",
      [tenantId, accountId, contentType],
    );
    const r = res.rows[0];
    if (!r) return null;
    return this.#mapCapabilityRow(r);
  }

  async listCapabilities(tenantId: string, accountId?: string): Promise<StoredCapability[]> {
    const res = accountId
      ? await this.#pool.query(
          "SELECT * FROM capability_snapshots WHERE tenant_id = $1 AND account_id = $2 ORDER BY content_type",
          [tenantId, accountId],
        )
      : await this.#pool.query(
          "SELECT * FROM capability_snapshots WHERE tenant_id = $1 ORDER BY account_id, content_type",
          [tenantId],
        );
    return res.rows.map((r) => this.#mapCapabilityRow(r));
  }

  #mapCapabilityRow(r: Record<string, unknown>): StoredCapability {
    return {
      id: String(r["id"]),
      tenantId: String(r["tenant_id"]),
      accountId: String(r["account_id"]),
      contentType: r["content_type"] as PlatformContentType,
      capabilityStatus: r["capability_status"] as StoredCapability["capabilityStatus"],
      transport: r["transport"] as StoredCapability["transport"],
      supportedOperations: (r["supported_operations_json"] as StoredCapability["supportedOperations"]) ?? [],
      draftSemantics: r["draft_semantics"] as StoredCapability["draftSemantics"],
      requiresUserPresence: Boolean(r["requires_user_presence"]),
      supportsProviderIdempotency: Boolean(r["supports_provider_idempotency"]),
      supportsStatusQuery: Boolean(r["supports_status_query"]),
      fieldRules: (r["field_rules_json"] as Record<string, unknown>) ?? {},
      mediaRules: (r["media_rules_json"] as Record<string, unknown>) ?? {},
      ...(typeof r["evidence_summary"] === "string" ? { evidenceSummary: r["evidence_summary"] } : {}),
      capabilityPolicyHash: String(r["capability_policy_hash"]),
      checkedAt: iso(r["checked_at"]),
      expiresAt: iso(r["expires_at"]),
    };
  }

  async saveVariant(variant: VariantRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO platform_variants (id, tenant_id, work_id, revision_id, account_id, content_type, payload_json, preview_html, validation_report_json, similarity_warnings_json, variant_sha256, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10::jsonb,$11,$12,$13)`,
      [
        variant.id,
        variant.tenantId,
        variant.workId,
        variant.revisionId,
        variant.accountId,
        variant.contentType,
        JSON.stringify(variant.payload),
        variant.previewHtml,
        JSON.stringify(variant.validationReport),
        JSON.stringify(variant.similarityWarnings),
        variant.variantSha256,
        variant.createdBy,
        variant.createdAt,
      ],
    );
  }

  async getVariant(tenantId: string, variantId: string): Promise<VariantRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM platform_variants WHERE tenant_id = $1 AND id = $2",
      [tenantId, variantId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return this.#mapVariantRow(r);
  }

  async listVariants(tenantId: string, workId?: string): Promise<VariantRecord[]> {
    const res = workId
      ? await this.#pool.query(
          "SELECT * FROM platform_variants WHERE tenant_id = $1 AND work_id = $2 ORDER BY created_at DESC",
          [tenantId, workId],
        )
      : await this.#pool.query(
          "SELECT * FROM platform_variants WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100",
          [tenantId],
        );
    return res.rows.map((r) => this.#mapVariantRow(r));
  }

  #mapVariantRow(r: Record<string, unknown>): VariantRecord {
    return {
      id: String(r["id"]),
      tenantId: String(r["tenant_id"]),
      workId: String(r["work_id"]),
      revisionId: String(r["revision_id"]),
      accountId: String(r["account_id"]),
      contentType: r["content_type"] as PlatformContentType,
      payload: (r["payload_json"] as Record<string, unknown>) ?? {},
      previewHtml: String(r["preview_html"]),
      validationReport: r["validation_report_json"] as VariantRecord["validationReport"],
      similarityWarnings: (r["similarity_warnings_json"] as VariantRecord["similarityWarnings"]) ?? [],
      variantSha256: String(r["variant_sha256"]),
      createdBy: String(r["created_by"]),
      createdAt: iso(r["created_at"]),
    };
  }

  async createBatch(batch: BatchRecord, items: BatchItemRecord[]): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO publication_batches (id, tenant_id, work_id, revision_id, batch_revision, phase, outcome, target_set_hash, binding_hash, requested_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [
          batch.id,
          batch.tenantId,
          batch.workId,
          batch.revisionId,
          batch.batchRevision,
          batch.phase,
          batch.outcome,
          batch.targetSetHash,
          batch.bindingHash,
          batch.requestedBy,
          batch.createdAt,
          batch.updatedAt,
        ],
      );
      for (const item of items) {
        await client.query(
          `INSERT INTO publication_items (id, batch_id, tenant_id, variant_id, account_id, content_type, operation, scheduled_at, intent_hash, state, consecutive_failures, last_failure_stage, last_failure_reason, remote_ref_json, evidence_json, reconciled_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16,$17)`,
          [
            item.id,
            item.batchId,
            item.tenantId,
            item.variantId,
            item.accountId,
            item.contentType,
            item.operation,
            item.scheduledAt ?? null,
            item.intentHash,
            item.state,
            item.consecutiveFailures,
            item.lastFailureStage ?? null,
            item.lastFailureReason ?? null,
            item.remoteRef ? JSON.stringify(item.remoteRef) : null,
            JSON.stringify(item.evidence),
            item.reconciledAt ?? null,
            item.updatedAt,
          ],
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async updateBatch(batch: BatchRecord): Promise<void> {
    await this.#pool.query(
      `UPDATE publication_batches SET batch_revision=$1, phase=$2, outcome=$3, target_set_hash=$4, binding_hash=$5, updated_at=$6
       WHERE tenant_id=$7 AND id=$8`,
      [
        batch.batchRevision,
        batch.phase,
        batch.outcome,
        batch.targetSetHash,
        batch.bindingHash,
        batch.updatedAt,
        batch.tenantId,
        batch.id,
      ],
    );
  }

  async getBatch(tenantId: string, batchId: string): Promise<BatchRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM publication_batches WHERE tenant_id = $1 AND id = $2",
      [tenantId, batchId],
    );
    const r = res.rows[0];
    return r ? this.#mapBatchRow(r) : null;
  }

  async listBatches(tenantId: string): Promise<BatchRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM publication_batches WHERE tenant_id = $1 ORDER BY updated_at DESC LIMIT 100",
      [tenantId],
    );
    return res.rows.map((r) => this.#mapBatchRow(r));
  }

  #mapBatchRow(r: Record<string, unknown>): BatchRecord {
    return {
      id: String(r["id"]),
      tenantId: String(r["tenant_id"]),
      workId: String(r["work_id"]),
      revisionId: String(r["revision_id"]),
      batchRevision: Number(r["batch_revision"]),
      phase: r["phase"] as BatchRecord["phase"],
      outcome: r["outcome"] as BatchRecord["outcome"],
      targetSetHash: String(r["target_set_hash"]),
      bindingHash: String(r["binding_hash"]),
      requestedBy: String(r["requested_by"]),
      createdAt: iso(r["created_at"]),
      updatedAt: iso(r["updated_at"]),
    };
  }

  async listBatchItems(tenantId: string, batchId: string): Promise<BatchItemRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM publication_items WHERE tenant_id = $1 AND batch_id = $2 ORDER BY id",
      [tenantId, batchId],
    );
    return res.rows.map((r) => this.#mapItemRow(r));
  }

  async getBatchItem(tenantId: string, itemId: string): Promise<BatchItemRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM publication_items WHERE tenant_id = $1 AND id = $2",
      [tenantId, itemId],
    );
    const r = res.rows[0];
    return r ? this.#mapItemRow(r) : null;
  }

  async updateBatchItem(item: BatchItemRecord): Promise<void> {
    await this.#pool.query(
      `UPDATE publication_items
       SET state=$1, consecutive_failures=$2, last_failure_stage=$3, last_failure_reason=$4, remote_ref_json=$5::jsonb, evidence_json=$6::jsonb, reconciled_at=$7, updated_at=$8
       WHERE tenant_id=$9 AND id=$10`,
      [
        item.state,
        item.consecutiveFailures,
        item.lastFailureStage ?? null,
        item.lastFailureReason ?? null,
        item.remoteRef ? JSON.stringify(item.remoteRef) : null,
        JSON.stringify(item.evidence),
        item.reconciledAt ?? null,
        item.updatedAt,
        item.tenantId,
        item.id,
      ],
    );
  }

  async listItemsByAccount(tenantId: string, accountId: string): Promise<BatchItemRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM publication_items WHERE tenant_id = $1 AND account_id = $2 ORDER BY updated_at DESC LIMIT 50",
      [tenantId, accountId],
    );
    return res.rows.map((r) => this.#mapItemRow(r));
  }

  #mapItemRow(r: Record<string, unknown>): BatchItemRecord {
    return {
      id: String(r["id"]),
      batchId: String(r["batch_id"]),
      tenantId: String(r["tenant_id"]),
      variantId: String(r["variant_id"]),
      accountId: String(r["account_id"]),
      contentType: r["content_type"] as PlatformContentType,
      operation: r["operation"] as BatchItemRecord["operation"],
      ...(r["scheduled_at"] ? { scheduledAt: iso(r["scheduled_at"]) } : {}),
      intentHash: String(r["intent_hash"]),
      state: r["state"] as BatchItemRecord["state"],
      consecutiveFailures: Number(r["consecutive_failures"] ?? 0),
      ...(typeof r["last_failure_stage"] === "string"
        ? { lastFailureStage: r["last_failure_stage"] }
        : {}),
      ...(typeof r["last_failure_reason"] === "string"
        ? { lastFailureReason: r["last_failure_reason"] }
        : {}),
      ...(r["remote_ref_json"]
        ? { remoteRef: r["remote_ref_json"] as NonNullable<BatchItemRecord["remoteRef"]> }
        : {}),
      evidence: (r["evidence_json"] as Array<Record<string, unknown>>) ?? [],
      ...(r["reconciled_at"] ? { reconciledAt: iso(r["reconciled_at"]) } : {}),
      updatedAt: iso(r["updated_at"]),
    };
  }

  async saveApprovalReceipt(receipt: ApprovalReceiptRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO approval_receipts (id, batch_id, tenant_id, binding_hash, target_set_hash, requested_by, approver_user_id, decision, note, jti, receipt_sha256, consumed_at, consumed_idempotency_key, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        receipt.id,
        receipt.batchId,
        receipt.tenantId,
        receipt.bindingHash,
        receipt.targetSetHash,
        receipt.requestedBy,
        receipt.approverUserId,
        receipt.decision,
        receipt.note,
        receipt.jti,
        receipt.receiptSha256,
        receipt.consumedAt ?? null,
        receipt.consumedIdempotencyKey ?? null,
        receipt.expiresAt,
        receipt.createdAt,
      ],
    );
  }

  async getApprovalReceipt(
    tenantId: string,
    approvalId: string,
  ): Promise<ApprovalReceiptRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM approval_receipts WHERE tenant_id = $1 AND id = $2",
      [tenantId, approvalId],
    );
    const r = res.rows[0];
    return r ? this.#mapApprovalRow(r) : null;
  }

  async listApprovalReceipts(tenantId: string, batchId: string): Promise<ApprovalReceiptRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM approval_receipts WHERE tenant_id = $1 AND batch_id = $2 ORDER BY created_at DESC",
      [tenantId, batchId],
    );
    return res.rows.map((r) => this.#mapApprovalRow(r));
  }

  async consumeApprovalReceipt(
    tenantId: string,
    approvalId: string,
    expectedBindingHash: string,
    idempotencyKey: string,
  ): Promise<{ ok: true; receipt: ApprovalReceiptRecord } | { ok: false; reason: string }> {
    const res = await this.#pool.query(
      `UPDATE approval_receipts
       SET consumed_at = NOW(), consumed_idempotency_key = $4
       WHERE tenant_id = $1 AND id = $2 AND decision = 'approved'
         AND binding_hash = $3 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING *`,
      [tenantId, approvalId, expectedBindingHash, idempotencyKey],
    );
    const r = res.rows[0];
    if (!r) {
      const existing = await this.getApprovalReceipt(tenantId, approvalId);
      if (!existing) return { ok: false, reason: "APPROVAL_NOT_FOUND" };
      if (existing.decision !== "approved") return { ok: false, reason: "APPROVAL_REJECTED" };
      if (existing.bindingHash !== expectedBindingHash) return { ok: false, reason: "STALE_APPROVAL" };
      if (existing.consumedAt) return { ok: false, reason: "APPROVAL_ALREADY_CONSUMED" };
      return { ok: false, reason: "APPROVAL_EXPIRED" };
    }
    return { ok: true, receipt: this.#mapApprovalRow(r) };
  }

  #mapApprovalRow(r: Record<string, unknown>): ApprovalReceiptRecord {
    return {
      id: String(r["id"]),
      batchId: String(r["batch_id"]),
      tenantId: String(r["tenant_id"]),
      bindingHash: String(r["binding_hash"]),
      targetSetHash: String(r["target_set_hash"]),
      requestedBy: String(r["requested_by"]),
      approverUserId: String(r["approver_user_id"]),
      decision: r["decision"] as ApprovalReceiptRecord["decision"],
      note: String(r["note"] ?? ""),
      jti: String(r["jti"]),
      receiptSha256: String(r["receipt_sha256"]),
      ...(r["consumed_at"] ? { consumedAt: iso(r["consumed_at"]) } : {}),
      ...(typeof r["consumed_idempotency_key"] === "string"
        ? { consumedIdempotencyKey: r["consumed_idempotency_key"] }
        : {}),
      expiresAt: iso(r["expires_at"]),
      createdAt: iso(r["created_at"]),
    };
  }

  async getIdempotency(tenantId: string, key: string): Promise<IdempotencyRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM idempotency_keys WHERE tenant_id = $1 AND idempotency_key = $2",
      [tenantId, key],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      tenantId: r.tenant_id,
      idempotencyKey: r.idempotency_key,
      operation: r.operation,
      requestHash: r.request_hash,
      response: r.response_json,
      createdAt: iso(r.created_at),
    };
  }

  async saveIdempotency(record: IdempotencyRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO idempotency_keys (tenant_id, idempotency_key, operation, request_hash, response_json, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`,
      [
        record.tenantId,
        record.idempotencyKey,
        record.operation,
        record.requestHash,
        JSON.stringify(record.response),
        record.createdAt,
      ],
    );
  }

  async saveEdgePairingCode(record: EdgePairingCodeRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO edge_pairing_codes (code_sha256, tenant_id, owner_user_id, display_name, expires_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [record.codeSha256, record.tenantId, record.ownerUserId, record.displayName, record.expiresAt],
    );
  }

  async consumeEdgePairingCode(codeSha256: string): Promise<EdgePairingCodeRecord | null> {
    const res = await this.#pool.query(
      `UPDATE edge_pairing_codes SET consumed_at = NOW()
       WHERE code_sha256 = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING *`,
      [codeSha256],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      codeSha256: r.code_sha256,
      tenantId: r.tenant_id,
      ownerUserId: r.owner_user_id,
      displayName: r.display_name,
      expiresAt: iso(r.expires_at),
      consumedAt: iso(r.consumed_at),
    };
  }

  async saveEdgeDevice(device: EdgeDeviceRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO edge_devices (id, tenant_id, owner_user_id, display_name, device_fingerprint, extension_version, supported_platforms_json, token_sha256, status, last_seen_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`,
      [
        device.id,
        device.tenantId,
        device.ownerUserId,
        device.displayName,
        device.deviceFingerprint,
        device.extensionVersion,
        JSON.stringify(device.supportedPlatforms),
        device.tokenSha256,
        device.status,
        device.lastSeenAt,
        device.createdAt,
      ],
    );
  }

  async getEdgeDeviceByTokenHash(tokenSha256: string): Promise<EdgeDeviceRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM edge_devices WHERE token_sha256 = $1 AND status <> 'revoked'",
      [tokenSha256],
    );
    const r = res.rows[0];
    return r ? this.#mapEdgeDevice(r) : null;
  }

  async listEdgeDevices(tenantId: string): Promise<EdgeDeviceRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM edge_devices WHERE tenant_id = $1 ORDER BY last_seen_at DESC",
      [tenantId],
    );
    return res.rows.map((r) => this.#mapEdgeDevice(r));
  }

  async touchEdgeDevice(deviceId: string, status: EdgeDeviceRecord["status"]): Promise<void> {
    await this.#pool.query(
      "UPDATE edge_devices SET status = $1, last_seen_at = NOW() WHERE id = $2",
      [status, deviceId],
    );
  }

  #mapEdgeDevice(r: Record<string, unknown>): EdgeDeviceRecord {
    return {
      id: String(r["id"]),
      tenantId: String(r["tenant_id"]),
      ownerUserId: String(r["owner_user_id"]),
      displayName: String(r["display_name"]),
      deviceFingerprint: String(r["device_fingerprint"]),
      extensionVersion: String(r["extension_version"]),
      supportedPlatforms: (r["supported_platforms_json"] as EdgeDeviceRecord["supportedPlatforms"]) ?? [],
      tokenSha256: String(r["token_sha256"]),
      status: r["status"] as EdgeDeviceRecord["status"],
      lastSeenAt: iso(r["last_seen_at"]),
      createdAt: iso(r["created_at"]),
    };
  }

  async createEdgeJob(job: EdgeJobRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO edge_jobs (id, tenant_id, device_id, batch_id, item_id, approval_id, binding_hash, payload_json, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)`,
      [
        job.id,
        job.tenantId,
        job.deviceId,
        job.batchId,
        job.itemId,
        job.approvalId,
        job.bindingHash,
        JSON.stringify(job.payload),
        job.status,
        job.createdAt,
        job.updatedAt,
      ],
    );
  }

  async claimQueuedEdgeJobs(deviceId: string, leaseSeconds: number): Promise<EdgeJobRecord[]> {
    const res = await this.#pool.query(
      `UPDATE edge_jobs
       SET status = 'claimed', lease_expires_at = NOW() + ($2 || ' seconds')::interval, updated_at = NOW()
       WHERE id IN (
         SELECT id FROM edge_jobs
         WHERE device_id = $1 AND (status = 'queued' OR (status = 'claimed' AND lease_expires_at < NOW()))
         ORDER BY created_at ASC
         LIMIT 5
         FOR UPDATE SKIP LOCKED
       )
       RETURNING *`,
      [deviceId, String(leaseSeconds)],
    );
    return res.rows.map((r) => this.#mapEdgeJob(r));
  }

  async getEdgeJob(deviceId: string, jobId: string): Promise<EdgeJobRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM edge_jobs WHERE device_id = $1 AND id = $2",
      [deviceId, jobId],
    );
    const r = res.rows[0];
    return r ? this.#mapEdgeJob(r) : null;
  }

  async updateEdgeJob(job: EdgeJobRecord): Promise<void> {
    await this.#pool.query(
      `UPDATE edge_jobs SET status=$1, result_json=$2::jsonb, updated_at=$3 WHERE id=$4 AND device_id=$5`,
      [job.status, job.result ? JSON.stringify(job.result) : null, job.updatedAt, job.id, job.deviceId],
    );
  }

  #mapEdgeJob(r: Record<string, unknown>): EdgeJobRecord {
    return {
      id: String(r["id"]),
      tenantId: String(r["tenant_id"]),
      deviceId: String(r["device_id"]),
      batchId: String(r["batch_id"]),
      itemId: String(r["item_id"]),
      approvalId: String(r["approval_id"]),
      bindingHash: String(r["binding_hash"]),
      payload: (r["payload_json"] as Record<string, unknown>) ?? {},
      status: r["status"] as EdgeJobRecord["status"],
      ...(r["lease_expires_at"] ? { leaseExpiresAt: iso(r["lease_expires_at"]) } : {}),
      ...(r["result_json"] ? { result: r["result_json"] as Record<string, unknown> } : {}),
      createdAt: iso(r["created_at"]),
      updatedAt: iso(r["updated_at"]),
    };
  }

  async getLastAuditHash(tenantId: string): Promise<string> {
    const res = await this.#pool.query(
      "SELECT event_sha256 FROM audit_events WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
      [tenantId],
    );
    return (res.rows[0]?.event_sha256 as string | undefined) ?? GENESIS_AUDIT_HASH;
  }

  async appendAuditEvent(event: AuditEventRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO audit_events (id, tenant_id, actor_user_id, action, entity_type, entity_id, payload_json, prev_event_sha256, event_sha256, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)`,
      [
        event.id,
        event.tenantId,
        event.actorUserId,
        event.action,
        event.entityType,
        event.entityId,
        JSON.stringify(event.payload),
        event.prevEventSha256,
        event.eventSha256,
        event.createdAt,
      ],
    );
  }

  async listAuditEvents(tenantId: string, limit = 100): Promise<AuditEventRecord[]> {
    const res = await this.#pool.query(
      "SELECT * FROM audit_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2",
      [tenantId, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      actorUserId: r.actor_user_id,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      payload: r.payload_json ?? {},
      prevEventSha256: r.prev_event_sha256,
      eventSha256: r.event_sha256,
      createdAt: iso(r.created_at),
    }));
  }

  async saveWebSession(session: WebSessionRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO web_sessions (session_sha256, user_id, tenant_id, email, role, scopes_json, csrf_token, expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
      [
        session.sessionSha256,
        session.userId,
        session.tenantId,
        session.email,
        session.role,
        JSON.stringify(session.scopes),
        session.csrfToken,
        session.expiresAt,
        session.createdAt,
      ],
    );
  }

  async getWebSession(sessionSha256: string): Promise<WebSessionRecord | null> {
    const res = await this.#pool.query(
      "SELECT * FROM web_sessions WHERE session_sha256 = $1 AND expires_at > NOW()",
      [sessionSha256],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      sessionSha256: r.session_sha256,
      userId: r.user_id,
      tenantId: r.tenant_id,
      email: r.email,
      role: r.role,
      scopes: r.scopes_json ?? [],
      csrfToken: r.csrf_token,
      expiresAt: iso(r.expires_at),
      createdAt: iso(r.created_at),
    };
  }

  async deleteWebSession(sessionSha256: string): Promise<void> {
    await this.#pool.query("DELETE FROM web_sessions WHERE session_sha256 = $1", [sessionSha256]);
  }

  async saveOidcState(state: OidcStateRecord): Promise<void> {
    await this.#pool.query(
      `INSERT INTO oidc_states (state_sha256, code_verifier, client_id, redirect_uri, return_to, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        state.stateSha256,
        state.codeVerifier,
        state.clientId,
        state.redirectUri,
        state.returnTo,
        state.expiresAt,
      ],
    );
  }

  async consumeOidcState(stateSha256: string): Promise<OidcStateRecord | null> {
    const res = await this.#pool.query(
      "DELETE FROM oidc_states WHERE state_sha256 = $1 AND expires_at > NOW() RETURNING *",
      [stateSha256],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      stateSha256: r.state_sha256,
      codeVerifier: r.code_verifier,
      clientId: r.client_id,
      redirectUri: r.redirect_uri,
      returnTo: r.return_to,
      expiresAt: iso(r.expires_at),
    };
  }
}

/**
 * In-memory HubStore strictly for hermetic unit tests (production server
 * requires DATABASE_URL and exclusively instantiates PostgresHubStore).
 */
export class MemoryHubStore implements HubStore {
  readonly #works = new Map<string, WorkRecord>();
  readonly #revisions = new Map<string, RevisionRecord>();
  readonly #accounts = new Map<string, AccountRecord>();
  readonly #credentials = new Map<string, StoredCredentialsRecord>();
  readonly #capabilities = new Map<string, StoredCapability>();
  readonly #variants = new Map<string, VariantRecord>();
  readonly #batches = new Map<string, BatchRecord>();
  readonly #items = new Map<string, BatchItemRecord>();
  readonly #approvals = new Map<string, ApprovalReceiptRecord>();
  readonly #idempotency = new Map<string, IdempotencyRecord>();
  readonly #pairingCodes = new Map<string, EdgePairingCodeRecord>();
  readonly #edgeDevices = new Map<string, EdgeDeviceRecord>();
  readonly #edgeJobs = new Map<string, EdgeJobRecord>();
  readonly #auditEvents: AuditEventRecord[] = [];
  readonly #sessions = new Map<string, WebSessionRecord>();
  readonly #oidcStates = new Map<string, OidcStateRecord>();

  async checkReady() {
    return { ok: true, migrationVersion: "001_initial_memory" };
  }
  async close() {}

  async createWorkWithRevision(work: WorkRecord, revision: RevisionRecord) {
    this.#works.set(work.id, structuredClone(work));
    this.#revisions.set(revision.id, structuredClone(revision));
  }
  async listWorks(tenantId: string) {
    return [...this.#works.values()]
      .filter((w) => w.tenantId === tenantId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async getWork(tenantId: string, workId: string) {
    const w = this.#works.get(workId);
    return w && w.tenantId === tenantId ? structuredClone(w) : null;
  }
  async getRevision(tenantId: string, revisionId: string) {
    const r = this.#revisions.get(revisionId);
    return r && r.tenantId === tenantId ? structuredClone(r) : null;
  }
  async listRevisions(tenantId: string, workId: string) {
    return [...this.#revisions.values()]
      .filter((r) => r.tenantId === tenantId && r.workId === workId)
      .sort((a, b) => b.revisionNumber - a.revisionNumber);
  }

  async upsertAccount(account: AccountRecord, credentials?: StoredCredentialsRecord) {
    this.#accounts.set(account.id, structuredClone(account));
    if (credentials) this.#credentials.set(credentials.accountId, structuredClone(credentials));
  }
  async listAccounts(tenantId: string) {
    return [...this.#accounts.values()].filter((a) => a.tenantId === tenantId);
  }
  async getAccount(tenantId: string, accountId: string) {
    const a = this.#accounts.get(accountId);
    return a && a.tenantId === tenantId ? structuredClone(a) : null;
  }
  async getCredentials(tenantId: string, accountId: string) {
    const c = this.#credentials.get(accountId);
    return c && c.tenantId === tenantId ? structuredClone(c) : null;
  }

  async upsertCapability(cap: StoredCapability) {
    this.#capabilities.set(`${cap.accountId}:${cap.contentType}`, structuredClone(cap));
  }
  async getCapability(tenantId: string, accountId: string, contentType: PlatformContentType) {
    const c = this.#capabilities.get(`${accountId}:${contentType}`);
    return c && c.tenantId === tenantId ? structuredClone(c) : null;
  }
  async listCapabilities(tenantId: string, accountId?: string) {
    return [...this.#capabilities.values()].filter(
      (c) => c.tenantId === tenantId && (!accountId || c.accountId === accountId),
    );
  }

  async saveVariant(variant: VariantRecord) {
    this.#variants.set(variant.id, structuredClone(variant));
  }
  async getVariant(tenantId: string, variantId: string) {
    const v = this.#variants.get(variantId);
    return v && v.tenantId === tenantId ? structuredClone(v) : null;
  }
  async listVariants(tenantId: string, workId?: string) {
    return [...this.#variants.values()].filter(
      (v) => v.tenantId === tenantId && (!workId || v.workId === workId),
    );
  }

  async createBatch(batch: BatchRecord, items: BatchItemRecord[]) {
    this.#batches.set(batch.id, structuredClone(batch));
    for (const item of items) this.#items.set(item.id, structuredClone(item));
  }
  async updateBatch(batch: BatchRecord) {
    this.#batches.set(batch.id, structuredClone(batch));
  }
  async getBatch(tenantId: string, batchId: string) {
    const b = this.#batches.get(batchId);
    return b && b.tenantId === tenantId ? structuredClone(b) : null;
  }
  async listBatches(tenantId: string) {
    return [...this.#batches.values()].filter((b) => b.tenantId === tenantId);
  }
  async listBatchItems(tenantId: string, batchId: string) {
    return [...this.#items.values()].filter((i) => i.tenantId === tenantId && i.batchId === batchId);
  }
  async getBatchItem(tenantId: string, itemId: string) {
    const i = this.#items.get(itemId);
    return i && i.tenantId === tenantId ? structuredClone(i) : null;
  }
  async updateBatchItem(item: BatchItemRecord) {
    this.#items.set(item.id, structuredClone(item));
  }
  async listItemsByAccount(tenantId: string, accountId: string) {
    return [...this.#items.values()].filter((i) => i.tenantId === tenantId && i.accountId === accountId);
  }

  async saveApprovalReceipt(receipt: ApprovalReceiptRecord) {
    this.#approvals.set(receipt.id, structuredClone(receipt));
  }
  async getApprovalReceipt(tenantId: string, approvalId: string) {
    const r = this.#approvals.get(approvalId);
    return r && r.tenantId === tenantId ? structuredClone(r) : null;
  }
  async listApprovalReceipts(tenantId: string, batchId: string) {
    return [...this.#approvals.values()].filter((r) => r.tenantId === tenantId && r.batchId === batchId);
  }
  async consumeApprovalReceipt(
    tenantId: string,
    approvalId: string,
    expectedBindingHash: string,
    idempotencyKey: string,
  ) {
    const r = this.#approvals.get(approvalId);
    if (!r || r.tenantId !== tenantId) return { ok: false as const, reason: "APPROVAL_NOT_FOUND" };
    if (r.decision !== "approved") return { ok: false as const, reason: "APPROVAL_REJECTED" };
    if (r.bindingHash !== expectedBindingHash) return { ok: false as const, reason: "STALE_APPROVAL" };
    if (r.consumedAt) return { ok: false as const, reason: "APPROVAL_ALREADY_CONSUMED" };
    if (Date.now() > Date.parse(r.expiresAt)) return { ok: false as const, reason: "APPROVAL_EXPIRED" };
    r.consumedAt = new Date().toISOString();
    r.consumedIdempotencyKey = idempotencyKey;
    return { ok: true as const, receipt: structuredClone(r) };
  }

  async getIdempotency(tenantId: string, key: string) {
    const r = this.#idempotency.get(`${tenantId}:${key}`);
    return r ? structuredClone(r) : null;
  }
  async saveIdempotency(record: IdempotencyRecord) {
    const k = `${record.tenantId}:${record.idempotencyKey}`;
    if (!this.#idempotency.has(k)) this.#idempotency.set(k, structuredClone(record));
  }

  async saveEdgePairingCode(record: EdgePairingCodeRecord) {
    this.#pairingCodes.set(record.codeSha256, structuredClone(record));
  }
  async consumeEdgePairingCode(codeSha256: string) {
    const r = this.#pairingCodes.get(codeSha256);
    if (!r || r.consumedAt || Date.now() > Date.parse(r.expiresAt)) return null;
    r.consumedAt = new Date().toISOString();
    return structuredClone(r);
  }
  async saveEdgeDevice(device: EdgeDeviceRecord) {
    this.#edgeDevices.set(device.id, structuredClone(device));
  }
  async getEdgeDeviceByTokenHash(tokenSha256: string) {
    for (const d of this.#edgeDevices.values()) {
      if (d.tokenSha256 === tokenSha256 && d.status !== "revoked") return structuredClone(d);
    }
    return null;
  }
  async listEdgeDevices(tenantId: string) {
    return [...this.#edgeDevices.values()].filter((d) => d.tenantId === tenantId);
  }
  async touchEdgeDevice(deviceId: string, status: EdgeDeviceRecord["status"]) {
    const d = this.#edgeDevices.get(deviceId);
    if (d) {
      d.status = status;
      d.lastSeenAt = new Date().toISOString();
    }
  }

  async createEdgeJob(job: EdgeJobRecord) {
    this.#edgeJobs.set(job.id, structuredClone(job));
  }
  async claimQueuedEdgeJobs(deviceId: string, leaseSeconds: number) {
    const now = Date.now();
    const out: EdgeJobRecord[] = [];
    for (const j of this.#edgeJobs.values()) {
      if (j.deviceId !== deviceId) continue;
      if (j.status === "queued" || (j.status === "claimed" && j.leaseExpiresAt && Date.parse(j.leaseExpiresAt) < now)) {
        j.status = "claimed";
        j.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
        j.updatedAt = new Date(now).toISOString();
        out.push(structuredClone(j));
      }
    }
    return out;
  }
  async getEdgeJob(deviceId: string, jobId: string) {
    const j = this.#edgeJobs.get(jobId);
    return j && j.deviceId === deviceId ? structuredClone(j) : null;
  }
  async updateEdgeJob(job: EdgeJobRecord) {
    this.#edgeJobs.set(job.id, structuredClone(job));
  }

  async getLastAuditHash(tenantId: string) {
    for (let i = this.#auditEvents.length - 1; i >= 0; i -= 1) {
      const ev = this.#auditEvents[i];
      if (ev && ev.tenantId === tenantId) return ev.eventSha256;
    }
    return GENESIS_AUDIT_HASH;
  }
  async appendAuditEvent(event: AuditEventRecord) {
    this.#auditEvents.push(structuredClone(event));
  }
  async listAuditEvents(tenantId: string, limit = 100) {
    return this.#auditEvents
      .filter((e) => e.tenantId === tenantId)
      .slice(-limit)
      .reverse();
  }

  async saveWebSession(session: WebSessionRecord) {
    this.#sessions.set(session.sessionSha256, structuredClone(session));
  }
  async getWebSession(sessionSha256: string) {
    const s = this.#sessions.get(sessionSha256);
    if (!s || Date.now() > Date.parse(s.expiresAt)) return null;
    return structuredClone(s);
  }
  async deleteWebSession(sessionSha256: string) {
    this.#sessions.delete(sessionSha256);
  }

  async saveOidcState(state: OidcStateRecord) {
    this.#oidcStates.set(state.stateSha256, structuredClone(state));
  }
  async consumeOidcState(stateSha256: string) {
    const s = this.#oidcStates.get(stateSha256);
    if (!s) return null;
    this.#oidcStates.delete(stateSha256);
    if (Date.now() > Date.parse(s.expiresAt)) return null;
    return structuredClone(s);
  }
}
