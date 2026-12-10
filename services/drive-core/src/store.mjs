/**
 * SQLite WAL Metadata, Versions, ACL & Resumable Upload Store (node:sqlite) for QuantDrive.
 *
 * Enforces:
 *   - PRAGMA journal_mode = WAL, synchronous = FULL, foreign_keys = ON
 *   - Tenant-isolated tables mirroring db/001_drive_schema.sql
 *   - Append-only immutability triggers on file_versions and audit_events
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS drives (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('personal', 'space', 'org')),
  name        TEXT NOT NULL,
  quota_bytes INTEGER NOT NULL DEFAULT 10737418240 CHECK (typeof(quota_bytes) = 'integer' AND quota_bytes > 0),
  used_bytes  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(used_bytes) = 'integer' AND used_bytes >= 0),
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drives_tenant
  ON drives (tenant_id, owner_id, kind);

CREATE TABLE IF NOT EXISTS nodes (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  drive_id            TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
  parent_id           TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  name                TEXT NOT NULL,
  mime_type           TEXT NOT NULL DEFAULT 'application/octet-stream',
  current_version_id  TEXT,
  current_version_num INTEGER NOT NULL DEFAULT 0 CHECK (typeof(current_version_num) = 'integer' AND current_version_num >= 0),
  size_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
  created_by          TEXT NOT NULL,
  trashed_at          TEXT,
  purged_at           TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nodes_tree
  ON nodes (tenant_id, drive_id, parent_id, trashed_at, purged_at, name);

CREATE TABLE IF NOT EXISTS file_versions (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  node_id                  TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  version_num              INTEGER NOT NULL CHECK (typeof(version_num) = 'integer' AND version_num >= 1),
  blob_sha256              TEXT NOT NULL,
  object_key               TEXT NOT NULL,
  size_bytes               INTEGER NOT NULL CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
  mime_type                TEXT NOT NULL DEFAULT 'application/octet-stream',
  scan_status              TEXT NOT NULL DEFAULT 'clean' CHECK (scan_status IN ('pending', 'clean', 'quarantined')),
  restored_from_version_id TEXT,
  created_by               TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  UNIQUE (node_id, version_num)
);

CREATE INDEX IF NOT EXISTS idx_file_versions_node
  ON file_versions (tenant_id, node_id, version_num DESC);

CREATE TABLE IF NOT EXISTS node_acl (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  node_id        TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'group', 'org')),
  principal_id   TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('viewer', 'editor', 'owner')),
  granted_by     TEXT NOT NULL,
  expires_at     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (node_id, principal_type, principal_id)
);

CREATE INDEX IF NOT EXISTS idx_node_acl_principal
  ON node_acl (tenant_id, principal_type, principal_id);

CREATE TABLE IF NOT EXISTS share_links (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  node_id        TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL UNIQUE,
  role           TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'editor')),
  allow_download INTEGER NOT NULL DEFAULT 1 CHECK (allow_download IN (0, 1)),
  password_hash  TEXT,
  expires_at     TEXT NOT NULL,
  revoked_at     TEXT,
  revoked_by     TEXT,
  created_by     TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_links_node
  ON share_links (tenant_id, node_id, created_at DESC);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  drive_id             TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
  parent_id            TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  node_id              TEXT REFERENCES nodes(id) ON DELETE CASCADE,
  file_name            TEXT NOT NULL,
  mime_type            TEXT NOT NULL DEFAULT 'application/octet-stream',
  expected_size_bytes  INTEGER CHECK (expected_size_bytes IS NULL OR (typeof(expected_size_bytes) = 'integer' AND expected_size_bytes >= 0)),
  expected_sha256      TEXT,
  chunk_size_bytes     INTEGER NOT NULL DEFAULT 5242880 CHECK (typeof(chunk_size_bytes) = 'integer' AND chunk_size_bytes > 0),
  status               TEXT NOT NULL CHECK (status IN ('initiated', 'uploading', 'completed', 'aborted')),
  storage_upload_id    TEXT NOT NULL,
  object_key           TEXT,
  created_by           TEXT NOT NULL,
  expires_at           TEXT NOT NULL,
  completed_version_id TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_tenant
  ON upload_sessions (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS upload_parts (
  upload_id   TEXT NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL,
  part_number INTEGER NOT NULL CHECK (typeof(part_number) = 'integer' AND part_number >= 1),
  size_bytes  INTEGER NOT NULL CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
  sha256      TEXT NOT NULL,
  etag        TEXT NOT NULL,
  object_key  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number)
);

CREATE TABLE IF NOT EXISTS audit_events (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  tenant_id     TEXT NOT NULL,
  node_id       TEXT,
  actor_id      TEXT NOT NULL,
  action        TEXT NOT NULL,
  consent_id    TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_tenant
  ON audit_events (tenant_id, seq DESC);

CREATE TRIGGER IF NOT EXISTS trg_file_versions_no_update
  BEFORE UPDATE ON file_versions
  FOR EACH ROW
  BEGIN
    SELECT RAISE(ABORT, 'file_versions is immutable');
  END;

CREATE TRIGGER IF NOT EXISTS trg_file_versions_no_delete
  BEFORE DELETE ON file_versions
  FOR EACH ROW
  BEGIN
    SELECT RAISE(ABORT, 'file_versions is immutable');
  END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_update
  BEFORE UPDATE ON audit_events
  FOR EACH ROW
  BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only');
  END;

CREATE TRIGGER IF NOT EXISTS trg_audit_events_no_delete
  BEFORE DELETE ON audit_events
  FOR EACH ROW
  BEGIN
    SELECT RAISE(ABORT, 'audit_events is append-only');
  END;
`;

export function openDriveStore(dbPath = ":memory:") {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = FULL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function withTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback failure
    }
    throw err;
  }
}
