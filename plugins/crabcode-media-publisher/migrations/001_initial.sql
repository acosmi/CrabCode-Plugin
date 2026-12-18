-- CrabPublish Hub PostgreSQL initial schema (001_initial.sql)
-- Idempotent migration for dedicated database `crabpublish` (least-privilege role `crabpublish_app`).

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_kind TEXT NOT NULL, -- 'media_ops_package' | 'markdown_import' | 'html_import'
  source_package_id TEXT,
  source_package_hash TEXT,
  latest_revision_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_works_tenant ON works (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS content_revisions (
  id TEXT PRIMARY KEY,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  revision_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  markdown_body TEXT NOT NULL,
  html_body TEXT NOT NULL,
  assets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  declarations_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  content_sha256 TEXT NOT NULL,
  frozen BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (work_id, revision_number)
);
CREATE INDEX IF NOT EXISTS idx_revisions_work ON content_revisions (work_id, revision_number DESC);

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  platform TEXT NOT NULL, -- 'wechat' | 'weibo' | 'toutiao' | 'dayu' | 'jianshu'
  display_name TEXT NOT NULL,
  account_fingerprint TEXT NOT NULL,
  transport TEXT NOT NULL, -- 'official_api' | 'official_mcp' | 'browser_edge' | 'manual'
  edge_device_id TEXT,
  status TEXT NOT NULL DEFAULT 'unverified', -- 'verified' | 'unverified' | 'disabled' | 'expired'
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, platform, account_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_accounts_tenant ON accounts (tenant_id, platform);

CREATE TABLE IF NOT EXISTS connector_credentials (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  key_version TEXT NOT NULL DEFAULT 'v1',
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  auth_tag_b64 TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS capability_snapshots (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL, -- 'wechat.article' | 'weibo.status' | 'weibo.long_article' | 'toutiao.article' | 'toutiao.micro_post' | ...
  capability_status TEXT NOT NULL DEFAULT 'unverified', -- 'verified' | 'unverified' | 'expired' | 'unsupported'
  transport TEXT NOT NULL,
  supported_operations_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  draft_semantics TEXT NOT NULL DEFAULT 'unverified', -- 'remote_draft' | 'prepared_local' | 'none' | 'unverified'
  requires_user_presence BOOLEAN NOT NULL DEFAULT TRUE,
  supports_provider_idempotency BOOLEAN NOT NULL DEFAULT FALSE,
  supports_status_query BOOLEAN NOT NULL DEFAULT FALSE,
  field_rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  media_rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence_summary TEXT,
  capability_policy_hash TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (account_id, content_type)
);

CREATE TABLE IF NOT EXISTS platform_variants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES content_revisions(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  preview_html TEXT NOT NULL,
  validation_report_json JSONB NOT NULL,
  similarity_warnings_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  variant_sha256 TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_variants_tenant_work ON platform_variants (tenant_id, work_id, created_at DESC);

CREATE TABLE IF NOT EXISTS publication_batches (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  work_id TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  revision_id TEXT NOT NULL REFERENCES content_revisions(id) ON DELETE CASCADE,
  batch_revision INTEGER NOT NULL DEFAULT 1,
  phase TEXT NOT NULL DEFAULT 'composing', -- 'composing' | 'preparing' | 'awaiting_approval' | 'dispatching' | 'reconciling' | 'terminal'
  outcome TEXT NOT NULL DEFAULT 'none', -- 'none' | 'succeeded' | 'partial' | 'failed' | 'cancelled'
  target_set_hash TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_batches_tenant ON publication_batches (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS publication_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES publication_batches(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  variant_id TEXT NOT NULL REFERENCES platform_variants(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL,
  operation TEXT NOT NULL, -- 'prepare_local' | 'save_draft' | 'publish_now' | 'schedule'
  scheduled_at TIMESTAMPTZ,
  intent_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_failure_stage TEXT,
  last_failure_reason TEXT,
  remote_ref_json JSONB,
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  reconciled_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_items_batch ON publication_items (batch_id);
CREATE INDEX IF NOT EXISTS idx_items_account_type ON publication_items (tenant_id, account_id, content_type, updated_at DESC);

CREATE TABLE IF NOT EXISTS approval_receipts (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES publication_batches(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  target_set_hash TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  approver_user_id TEXT NOT NULL,
  decision TEXT NOT NULL, -- 'approved' | 'rejected'
  note TEXT NOT NULL DEFAULT '',
  jti TEXT NOT NULL,
  receipt_sha256 TEXT NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_idempotency_key TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_approvals_batch ON approval_receipts (batch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS edge_devices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  device_fingerprint TEXT NOT NULL,
  extension_version TEXT NOT NULL DEFAULT '0.2.0',
  supported_platforms_json JSONB NOT NULL DEFAULT '["toutiao"]'::jsonb,
  token_sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'online', -- 'online' | 'offline' | 'revoked'
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_edge_devices_tenant ON edge_devices (tenant_id, status);

CREATE TABLE IF NOT EXISTS edge_pairing_codes (
  code_sha256 TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS edge_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL REFERENCES edge_devices(id) ON DELETE CASCADE,
  batch_id TEXT NOT NULL REFERENCES publication_batches(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES publication_items(id) ON DELETE CASCADE,
  approval_id TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- 'queued' | 'claimed' | 'prepared_local' | 'action_required' | 'failed' | 'completed'
  lease_expires_at TIMESTAMPTZ,
  result_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_edge_jobs_device ON edge_jobs (device_id, status);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_event_sha256 TEXT NOT NULL,
  event_sha256 TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_events (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS web_sessions (
  session_sha256 TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'member',
  scopes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS oidc_states (
  state_sha256 TEXT PRIMARY KEY,
  code_verifier TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '/app',
  expires_at TIMESTAMPTZ NOT NULL
);

INSERT INTO schema_migrations (version) VALUES ('001_initial') ON CONFLICT DO NOTHING;
