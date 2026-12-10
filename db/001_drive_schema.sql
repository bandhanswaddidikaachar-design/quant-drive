-- QuantDrive PostgreSQL Schema (db/001_drive_schema.sql)
-- Standalone isolated schema `quant_drive` with strict fail-closed tenant RLS (ADR-031, ADR-025).
-- Mirrors the runtime SQLite WAL contract in services/drive-core/src/store.mjs.

CREATE SCHEMA IF NOT EXISTS quant_drive;

CREATE TABLE IF NOT EXISTS quant_drive.drives (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('personal', 'space', 'org')),
  name        TEXT NOT NULL,
  quota_bytes BIGINT NOT NULL DEFAULT 10737418240 CHECK (quota_bytes > 0),
  used_bytes  BIGINT NOT NULL DEFAULT 0 CHECK (used_bytes >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_drives_tenant
  ON quant_drive.drives (tenant_id, owner_id, kind);

CREATE TABLE IF NOT EXISTS quant_drive.nodes (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  drive_id            TEXT NOT NULL REFERENCES quant_drive.drives(id) ON DELETE CASCADE,
  parent_id           TEXT REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  name                TEXT NOT NULL,
  mime_type           TEXT NOT NULL DEFAULT 'application/octet-stream',
  current_version_id  TEXT,
  current_version_num INTEGER NOT NULL DEFAULT 0 CHECK (current_version_num >= 0),
  size_bytes          BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  created_by          TEXT NOT NULL,
  trashed_at          TIMESTAMPTZ,
  purged_at           TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_nodes_tree
  ON quant_drive.nodes (tenant_id, drive_id, parent_id, trashed_at, purged_at, name);

CREATE TABLE IF NOT EXISTS quant_drive.file_versions (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  node_id                  TEXT NOT NULL REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  version_num              INTEGER NOT NULL CHECK (version_num >= 1),
  blob_sha256              TEXT NOT NULL,
  object_key               TEXT NOT NULL,
  size_bytes               BIGINT NOT NULL CHECK (size_bytes >= 0),
  mime_type                TEXT NOT NULL DEFAULT 'application/octet-stream',
  scan_status              TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('pending', 'clean', 'quarantined')),
  restored_from_version_id TEXT,
  created_by               TEXT NOT NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (node_id, version_num)
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_versions_node
  ON quant_drive.file_versions (tenant_id, node_id, version_num DESC);

CREATE TABLE IF NOT EXISTS quant_drive.node_acl (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  node_id        TEXT NOT NULL REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'group', 'org')),
  principal_id   TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('viewer', 'editor', 'owner')),
  granted_by     TEXT NOT NULL,
  expires_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (node_id, principal_type, principal_id)
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_acl_principal
  ON quant_drive.node_acl (tenant_id, principal_type, principal_id);

CREATE TABLE IF NOT EXISTS quant_drive.share_links (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  node_id        TEXT NOT NULL REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL UNIQUE,
  role           TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
  allow_download BOOLEAN NOT NULL DEFAULT true,
  password_hash  TEXT,
  expires_at     TIMESTAMPTZ NOT NULL,
  revoked_at     TIMESTAMPTZ,
  revoked_by     TEXT,
  created_by     TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_shares_node
  ON quant_drive.share_links (tenant_id, node_id, created_at DESC);

CREATE TABLE IF NOT EXISTS quant_drive.upload_sessions (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  drive_id             TEXT NOT NULL REFERENCES quant_drive.drives(id) ON DELETE CASCADE,
  parent_id            TEXT REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  node_id              TEXT REFERENCES quant_drive.nodes(id) ON DELETE CASCADE,
  file_name            TEXT NOT NULL,
  mime_type            TEXT NOT NULL DEFAULT 'application/octet-stream',
  expected_size_bytes  BIGINT CHECK (expected_size_bytes IS NULL OR expected_size_bytes >= 0),
  expected_sha256      TEXT,
  chunk_size_bytes     INTEGER NOT NULL DEFAULT 5242880 CHECK (chunk_size_bytes > 0),
  status               TEXT NOT NULL CHECK (status IN ('initiated', 'uploading', 'completed', 'aborted')),
  storage_upload_id    TEXT NOT NULL,
  object_key           TEXT,
  created_by           TEXT NOT NULL,
  expires_at           TIMESTAMPTZ NOT NULL,
  completed_version_id TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quant_drive_uploads_tenant
  ON quant_drive.upload_sessions (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS quant_drive.upload_parts (
  upload_id   TEXT NOT NULL REFERENCES quant_drive.upload_sessions(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (part_number >= 1),
  size_bytes  BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256      TEXT NOT NULL,
  etag        TEXT NOT NULL,
  object_key  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (upload_id, part_number)
);

CREATE TABLE IF NOT EXISTS quant_drive.audit_events (
  seq           BIGSERIAL PRIMARY KEY,
  id            TEXT NOT NULL UNIQUE,
  tenant_id     TEXT NOT NULL,
  node_id       TEXT,
  actor_id      TEXT NOT NULL,
  action        TEXT NOT NULL,
  consent_id    TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION quant_drive.deny_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'quant_drive append-only table cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_quant_drive_versions_immutable ON quant_drive.file_versions;
CREATE TRIGGER trg_quant_drive_versions_immutable
  BEFORE UPDATE OR DELETE ON quant_drive.file_versions
  FOR EACH ROW EXECUTE FUNCTION quant_drive.deny_append_only_mutation();

DROP TRIGGER IF EXISTS trg_quant_drive_audit_immutable ON quant_drive.audit_events;
CREATE TRIGGER trg_quant_drive_audit_immutable
  BEFORE UPDATE OR DELETE ON quant_drive.audit_events
  FOR EACH ROW EXECUTE FUNCTION quant_drive.deny_append_only_mutation();

-- Strict fail-closed Tenant Row-Level Security
ALTER TABLE quant_drive.drives ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.drives FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.nodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.nodes FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.file_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.file_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.node_acl ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.node_acl FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.share_links FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.upload_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.upload_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.upload_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.upload_parts FORCE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_drive.audit_events FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'drives',
    'nodes',
    'file_versions',
    'node_acl',
    'share_links',
    'upload_sessions',
    'upload_parts',
    'audit_events'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON quant_drive.%I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON quant_drive.%I USING (tenant_id = current_setting(''app.current_tenant'', true)) WITH CHECK (tenant_id = current_setting(''app.current_tenant'', true))',
      tbl
    );
  END LOOP;
END;
$$;
