-- ViceClips SaaS foundation schema (PostgreSQL 15+).
-- This is a migration foundation only. The current Express application still uses
-- in-memory jobs and invite-code sessions until the database adapter is connected.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS vc_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  password_hash TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  avatar_url TEXT,
  email_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE vc_users ADD COLUMN IF NOT EXISTS password_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS vc_users_email_lower_uq ON vc_users (lower(email));

CREATE TABLE IF NOT EXISTS vc_workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  owner_user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vc_workspace_members (
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','editor','viewer')),
  invited_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  joined_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS vc_workspace_members_user_idx ON vc_workspace_members(user_id);

CREATE TABLE IF NOT EXISTS vc_api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  created_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  label TEXT NOT NULL DEFAULT 'API key',
  key_prefix TEXT NOT NULL,
  token_hash BYTEA NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT ARRAY['workspace:read','jobs:read','clips:read']::TEXT[],
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_api_keys_workspace_idx ON vc_api_keys(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS vc_api_keys_active_idx ON vc_api_keys(workspace_id, revoked_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS vc_workspace_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  invited_email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor','viewer')),
  token_hash BYTEA NOT NULL UNIQUE,
  created_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_workspace_invites_workspace_idx ON vc_workspace_invites(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS vc_workspace_invites_email_idx ON vc_workspace_invites(lower(invited_email)) WHERE accepted_at IS NULL;

CREATE TABLE IF NOT EXISTS vc_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES vc_users(id) ON DELETE CASCADE,
  token_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_sessions_expiry_idx ON vc_sessions(expires_at);

CREATE TABLE IF NOT EXISTS vc_projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  created_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT 'Untitled project',
  source_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived','deleted')),
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_projects_workspace_updated_idx ON vc_projects(workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS vc_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  project_id UUID REFERENCES vc_projects(id) ON DELETE SET NULL,
  uploaded_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  asset_kind TEXT NOT NULL CHECK (asset_kind IN ('source_video','clip','thumbnail','transcript','voiceover','broll','caption_track','other')),
  storage_provider TEXT NOT NULL DEFAULT 'local',
  object_key TEXT NOT NULL,
  original_filename TEXT,
  mime_type TEXT,
  byte_size BIGINT NOT NULL DEFAULT 0 CHECK (byte_size >= 0),
  sha256 TEXT,
  duration_seconds NUMERIC(12,3),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(storage_provider, object_key)
);
CREATE INDEX IF NOT EXISTS vc_assets_workspace_created_idx ON vc_assets(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vc_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  project_id UUID REFERENCES vc_projects(id) ON DELETE SET NULL,
  requested_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  source_asset_id UUID REFERENCES vc_assets(id) ON DELETE SET NULL,
  result_asset_id UUID REFERENCES vc_assets(id) ON DELETE SET NULL,
  job_kind TEXT NOT NULL CHECK (job_kind IN ('download','transcribe','highlight','render','voiceover','translate','broll','publish')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','completed','failed','cancelled')),
  progress SMALLINT NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  worker_id TEXT,
  lease_until TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_jobs_workspace_created_idx ON vc_jobs(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS vc_jobs_queue_idx ON vc_jobs(status, created_at) WHERE status IN ('queued','processing');

CREATE TABLE IF NOT EXISTS vc_brand_kits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT 'Default',
  logo_asset_id UUID REFERENCES vc_assets(id) ON DELETE SET NULL,
  primary_color TEXT NOT NULL DEFAULT '#FFFFFF',
  accent_color TEXT NOT NULL DEFAULT '#FFD84D',
  font_family TEXT NOT NULL DEFAULT 'Arial',
  caption_preset TEXT NOT NULL DEFAULT 'karaoke',
  overlay_settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_brand_kits_workspace_idx ON vc_brand_kits(workspace_id);

CREATE TABLE IF NOT EXISTS vc_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL UNIQUE REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'stripe',
  provider_customer_id TEXT UNIQUE,
  provider_subscription_id TEXT UNIQUE,
  provider_price_id TEXT,
  plan_key TEXT NOT NULL DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'incomplete',
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vc_credit_accounts (
  workspace_id UUID PRIMARY KEY REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS vc_credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  job_id UUID REFERENCES vc_jobs(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  delta BIGINT NOT NULL CHECK (delta <> 0),
  reason TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_credit_ledger_workspace_idx ON vc_credit_ledger(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS vc_oauth_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  connected_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  platform TEXT NOT NULL CHECK (platform IN ('youtube','tiktok','instagram','facebook','linkedin','x')),
  external_account_id TEXT NOT NULL,
  account_name TEXT NOT NULL DEFAULT '',
  scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  access_token_ciphertext BYTEA,
  refresh_token_ciphertext BYTEA,
  token_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'connected',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(workspace_id, platform, external_account_id)
);

CREATE TABLE IF NOT EXISTS vc_scheduled_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  project_id UUID REFERENCES vc_projects(id) ON DELETE SET NULL,
  clip_asset_id UUID REFERENCES vc_assets(id) ON DELETE SET NULL,
  connection_id UUID REFERENCES vc_oauth_connections(id) ON DELETE SET NULL,
  platform TEXT NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  scheduled_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','publishing','published','failed','cancelled')),
  external_post_id TEXT,
  error_message TEXT,
  created_by UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_scheduled_posts_calendar_idx ON vc_scheduled_posts(workspace_id, scheduled_at);
ALTER TABLE vc_scheduled_posts ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS vc_audit_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID REFERENCES vc_workspaces(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES vc_users(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vc_audit_events_workspace_idx ON vc_audit_events(workspace_id, created_at DESC);


CREATE TABLE IF NOT EXISTS vc_billing_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stripe_event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  workspace_id UUID REFERENCES vc_workspaces(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS vc_billing_events_workspace_idx ON vc_billing_events(workspace_id, processed_at DESC);
