import type {
  CapabilitySnapshot,
  PlatformContentType,
  PlatformId,
  PublishOperation,
  RemoteRef,
  TransportKind,
  ValidationReport,
} from "../../connector-sdk/src/types.ts";
import type { EncryptedBlob } from "../../policy-gateway/src/vault.ts";

export interface WorkRecord {
  id: string;
  tenantId: string;
  ownerUserId: string;
  title: string;
  sourceKind: "media_ops_package" | "markdown_import" | "html_import";
  sourcePackageId?: string;
  sourcePackageHash?: string;
  latestRevisionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RevisionRecord {
  id: string;
  workId: string;
  tenantId: string;
  revisionNumber: number;
  title: string;
  summary: string;
  markdownBody: string;
  htmlBody: string;
  assets: Array<Record<string, unknown>>;
  declarations: Record<string, unknown>;
  contentSha256: string;
  frozen: boolean;
  createdBy: string;
  createdAt: string;
}

export interface AccountRecord {
  id: string;
  tenantId: string;
  platform: PlatformId;
  displayName: string;
  accountFingerprint: string;
  transport: TransportKind;
  edgeDeviceId?: string;
  status: "verified" | "unverified" | "disabled" | "expired";
  hasCredentials: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface VariantRecord {
  id: string;
  tenantId: string;
  workId: string;
  revisionId: string;
  accountId: string;
  contentType: PlatformContentType;
  payload: Record<string, unknown>;
  previewHtml: string;
  validationReport: ValidationReport;
  similarityWarnings: Array<{
    conflictingItemId: string;
    conflictingContentType: PlatformContentType;
    similarity: number;
    blocked: boolean;
    message: string;
  }>;
  variantSha256: string;
  createdBy: string;
  createdAt: string;
}

export type BatchPhase =
  | "composing"
  | "preparing"
  | "awaiting_approval"
  | "dispatching"
  | "reconciling"
  | "terminal";

export type BatchOutcome = "none" | "succeeded" | "partial" | "failed" | "cancelled";

export type ItemState =
  | "queued"
  | "validating"
  | "prepared_local"
  | "remote_draft"
  | "submitted"
  | "under_review"
  | "published"
  | "action_required"
  | "retry_wait"
  | "rejected"
  | "failed"
  | "cancelled"
  | "blocked"
  | "unknown";

export interface BatchRecord {
  id: string;
  tenantId: string;
  workId: string;
  revisionId: string;
  batchRevision: number;
  phase: BatchPhase;
  outcome: BatchOutcome;
  targetSetHash: string;
  bindingHash: string;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BatchItemRecord {
  id: string;
  batchId: string;
  tenantId: string;
  variantId: string;
  accountId: string;
  contentType: PlatformContentType;
  operation: PublishOperation;
  scheduledAt?: string;
  intentHash: string;
  state: ItemState;
  consecutiveFailures: number;
  lastFailureStage?: string;
  lastFailureReason?: string;
  remoteRef?: RemoteRef;
  evidence: Array<Record<string, unknown>>;
  reconciledAt?: string;
  updatedAt: string;
}

export interface ApprovalReceiptRecord {
  id: string;
  batchId: string;
  tenantId: string;
  bindingHash: string;
  targetSetHash: string;
  requestedBy: string;
  approverUserId: string;
  decision: "approved" | "rejected";
  note: string;
  jti: string;
  receiptSha256: string;
  consumedAt?: string;
  consumedIdempotencyKey?: string;
  expiresAt: string;
  createdAt: string;
}

export interface EdgeDeviceRecord {
  id: string;
  tenantId: string;
  ownerUserId: string;
  displayName: string;
  deviceFingerprint: string;
  extensionVersion: string;
  supportedPlatforms: PlatformId[];
  tokenSha256: string;
  status: "online" | "offline" | "revoked";
  lastSeenAt: string;
  createdAt: string;
}

export interface EdgePairingCodeRecord {
  codeSha256: string;
  tenantId: string;
  ownerUserId: string;
  displayName: string;
  expiresAt: string;
  consumedAt?: string;
}

export interface EdgeJobRecord {
  id: string;
  tenantId: string;
  deviceId: string;
  batchId: string;
  itemId: string;
  approvalId: string;
  bindingHash: string;
  payload: Record<string, unknown>;
  status: "queued" | "claimed" | "prepared_local" | "action_required" | "failed" | "completed";
  leaseExpiresAt?: string;
  result?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AuditEventRecord {
  id: string;
  tenantId: string;
  actorUserId: string;
  action: string;
  entityType: string;
  entityId: string;
  payload: Record<string, unknown>;
  prevEventSha256: string;
  eventSha256: string;
  createdAt: string;
}

export interface IdempotencyRecord {
  tenantId: string;
  idempotencyKey: string;
  operation: string;
  requestHash: string;
  response: Record<string, unknown>;
  createdAt: string;
}

export interface WebSessionRecord {
  sessionSha256: string;
  userId: string;
  tenantId: string;
  email: string;
  role: string;
  scopes: string[];
  csrfToken: string;
  expiresAt: string;
  createdAt: string;
}

export interface OidcStateRecord {
  stateSha256: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  returnTo: string;
  expiresAt: string;
}

export interface StoredCredentialsRecord {
  accountId: string;
  tenantId: string;
  blob: EncryptedBlob;
  updatedAt: string;
}

export type StoredCapability = CapabilitySnapshot & { tenantId: string };
