import { canonicalSha256 } from "../../policy-gateway/src/jcs.ts";

export type PlatformId = "wechat" | "weibo" | "toutiao" | "dayu" | "jianshu";

export type PlatformContentType =
  | "wechat.article"
  | "weibo.status"
  | "weibo.long_article"
  | "toutiao.article"
  | "toutiao.micro_post"
  | "toutiao.short_video"
  | "dayu.article"
  | "jianshu.article";

export type PublishOperation = "prepare_local" | "save_draft" | "publish_now" | "schedule";

export type TransportKind = "official_api" | "official_mcp" | "browser_edge" | "manual";

export type CapabilityStatus = "verified" | "unverified" | "expired" | "unsupported";

export type DraftSemantics = "remote_draft" | "prepared_local" | "none" | "unverified";

export type AdapterOutcome =
  | "ok"
  | "action_required"
  | "retryable_error"
  | "permanent_error"
  | "ambiguous";

export interface AdapterDescriptor {
  id: string;
  platform: PlatformId;
  contentTypes: readonly PlatformContentType[];
  transport: TransportKind;
  version: string;
}

export interface AccountRef {
  accountId: string;
  tenantId: string;
  platform: PlatformId;
  displayName: string;
  accountFingerprint: string;
  transport: TransportKind;
  edgeDeviceId?: string;
}

export interface CapabilitySnapshot {
  id: string;
  accountId: string;
  contentType: PlatformContentType;
  capabilityStatus: CapabilityStatus;
  transport: TransportKind;
  supportedOperations: PublishOperation[];
  draftSemantics: DraftSemantics;
  requiresUserPresence: boolean;
  supportsProviderIdempotency: boolean;
  supportsStatusQuery: boolean;
  fieldRules: Record<string, unknown>;
  mediaRules: Record<string, unknown>;
  evidenceSummary?: string;
  capabilityPolicyHash: string;
  checkedAt: string;
  expiresAt: string;
}

export interface PublicationIntent {
  batchId: string;
  itemId: string;
  workId: string;
  revisionId: string;
  variantId: string;
  account: AccountRef;
  contentType: PlatformContentType;
  operation: PublishOperation;
  title: string;
  summary: string;
  markdownBody: string;
  htmlBody: string;
  wrapperText?: string;
  coverAssetUrl?: string;
  declarations: Record<string, unknown>;
  scheduledAt?: string;
}

export interface ValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface CompiledPayload {
  contentType: PlatformContentType;
  fields: Record<string, unknown>;
  payloadSha256: string;
}

export interface RemoteRef {
  draftId?: string;
  articleId?: string;
  articleUrl?: string;
  wrapperStatusId?: string;
  wrapperStatusUrl?: string;
  publishId?: string;
  remoteUrl?: string;
  edgeJobId?: string;
}

export interface SubmitResult {
  outcome: AdapterOutcome;
  itemState:
    | "prepared_local"
    | "remote_draft"
    | "submitted"
    | "under_review"
    | "published"
    | "action_required"
    | "retry_wait"
    | "failed"
    | "unknown";
  reasonCode: string;
  message: string;
  remoteRef?: RemoteRef;
  evidence?: Record<string, unknown>;
}

export interface AttemptContext {
  tenantId: string;
  idempotencyKey: string;
  approvalId: string;
  bindingHash: string;
  credentials?: Record<string, unknown>;
  fetchFn?: typeof fetch;
  enqueueEdgeJob?: (payload: Record<string, unknown>) => Promise<{ edgeJobId: string }>;
}

export interface PublisherAdapter {
  descriptor(): AdapterDescriptor;
  discoverCapabilities(
    account: AccountRef,
    contentType: PlatformContentType,
    credentials?: Record<string, unknown>,
    fetchFn?: typeof fetch,
  ): Promise<CapabilitySnapshot>;
  validate(intent: PublicationIntent, capability: CapabilitySnapshot): ValidationReport;
  compile(intent: PublicationIntent): CompiledPayload;
  submit(
    payload: CompiledPayload,
    intent: PublicationIntent,
    ctx: AttemptContext,
  ): Promise<SubmitResult>;
  reconcile(
    remote: RemoteRef | undefined,
    intent: PublicationIntent,
    ctx: AttemptContext,
  ): Promise<SubmitResult>;
}

export const CIRCUIT_BREAKER_THRESHOLD = 3;
export const TOUTIAO_SIMILARITY_BLOCK_THRESHOLD = 0.72;

export function platformFromContentType(ct: PlatformContentType): PlatformId {
  const prefix = ct.split(".")[0];
  switch (prefix) {
    case "wechat":
    case "weibo":
    case "toutiao":
    case "dayu":
    case "jianshu":
      return prefix;
    default:
      throw new Error(`Unsupported content type: ${ct}`);
  }
}

export function buildUnverifiedCapability(
  accountId: string,
  contentType: PlatformContentType,
  transport: TransportKind,
  draftSemantics: DraftSemantics,
  fieldRules: Record<string, unknown>,
  mediaRules: Record<string, unknown>,
  reason: string,
): CapabilitySnapshot {
  const now = new Date();
  const expires = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const policyBasis = {
    contentType,
    transport,
    draftSemantics,
    fieldRules,
    mediaRules,
    supportedOperations: [],
  };
  return {
    id: `cap-${canonicalSha256({ accountId, contentType }).slice(0, 16)}`,
    accountId,
    contentType,
    capabilityStatus: "unverified",
    transport,
    supportedOperations: [],
    draftSemantics,
    requiresUserPresence: transport === "browser_edge",
    supportsProviderIdempotency: false,
    supportsStatusQuery: transport !== "browser_edge",
    fieldRules,
    mediaRules,
    evidenceSummary: reason,
    capabilityPolicyHash: canonicalSha256(policyBasis),
    checkedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
  };
}
