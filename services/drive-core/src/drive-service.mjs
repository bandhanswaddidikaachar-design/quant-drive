/**
 * QuantDrive Core Domain Service.
 *
 * Implements:
 *   - Durable tenant-isolated drives, folders & files in SQLite WAL
 *   - Immutable file_versions with SHA-256 verification & non-destructive rollback
 *   - Fine-grained ACLs (owner, editor, viewer) with folder inheritance & expiry
 *   - Expiring & revocable share links with optional password protection
 *   - Resumable chunked upload sessions (init -> part -> complete / abort)
 *   - Pluggable ObjectStoreAdapter (local content-addressed disk or Cloudflare R2 / SeaweedFS S3v4)
 */

import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";

import {
  ACL_ROLES,
  assertActor,
  canRolePerform,
  isValidRole,
  requireNodeAccess,
  resolveDriveRole,
  resolveNodeRole,
} from "./acl.mjs";
import { sha256Hex } from "./object-store.mjs";
import { withTransaction } from "./store.mjs";

const DEFAULT_UPLOAD_TTL_SECONDS = 3600;
const DEFAULT_SHARE_TTL_SECONDS = 86400;

function nowIso(clock) {
  return typeof clock === "function" ? clock() : new Date().toISOString();
}

function validateNodeName(name) {
  if (typeof name !== "string") {
    throw Object.assign(new Error("Node name must be a string"), { status: 400, code: "INVALID_NAME" });
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\]/.test(trimmed)) {
    throw Object.assign(new Error("Invalid file or folder name"), { status: 400, code: "INVALID_NAME" });
  }
  return trimmed;
}

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expectedHex] = String(storedHash || "").split(":");
  if (!salt || !expectedHex) return false;
  const derived = scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

function formatDrive(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    ownerId: row.owner_id,
    kind: row.kind,
    name: row.name,
    quotaBytes: row.quota_bytes,
    usedBytes: row.used_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatVersion(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    nodeId: row.node_id,
    versionNum: row.version_num,
    blobSha256: row.blob_sha256,
    objectKey: row.object_key,
    sizeBytes: row.size_bytes,
    mimeType: row.mime_type,
    scanStatus: row.scan_status,
    restoredFromVersionId: row.restored_from_version_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function formatNode(row, currentVersion = null, role = null) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    driveId: row.drive_id,
    parentId: row.parent_id,
    kind: row.kind,
    name: row.name,
    mimeType: row.mime_type,
    currentVersionId: row.current_version_id,
    currentVersionNum: row.current_version_num,
    sizeBytes: row.size_bytes,
    createdBy: row.created_by,
    trashedAt: row.trashed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(role ? { effectiveRole: role } : {}),
    ...(currentVersion ? { currentVersion: formatVersion(currentVersion) } : {}),
  };
}

function formatShareLink(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    nodeId: row.node_id,
    role: row.role,
    allowDownload: row.allow_download === 1,
    hasPassword: Boolean(row.password_hash),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function formatUploadSession(row, parts = []) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    driveId: row.drive_id,
    parentId: row.parent_id,
    nodeId: row.node_id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    expectedSizeBytes: row.expected_size_bytes,
    expectedSha256: row.expected_sha256,
    chunkSizeBytes: row.chunk_size_bytes,
    status: row.status,
    storageUploadId: row.storage_upload_id,
    objectKey: row.object_key,
    createdBy: row.created_by,
    expiresAt: row.expires_at,
    completedVersionId: row.completed_version_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    parts: parts.map((p) => ({
      partNumber: p.part_number,
      sizeBytes: p.size_bytes,
      sha256: p.sha256,
      etag: p.etag,
      createdAt: p.created_at,
    })),
  };
}

export class DriveService {
  constructor(db, objectStore, options = {}) {
    this.db = db;
    this.objectStore = objectStore;
    this.clock = options.clock || (() => new Date().toISOString());
  }

  #recordAudit(tenantId, nodeId, actorId, action, metadata = {}, consentId = null) {
    const ts = nowIso(this.clock);
    this.db
      .prepare(
        `INSERT INTO audit_events (id, tenant_id, node_id, actor_id, action, consent_id, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `aud_${randomUUID()}`,
        tenantId,
        nodeId || null,
        actorId,
        action,
        consentId,
        JSON.stringify(metadata),
        ts,
      );
  }

  #assertTargetParentAccess(actor, driveId, parentId, action = "write") {
    const driveAccess = resolveDriveRole(this.db, driveId, actor);
    if (!driveAccess.exists) {
      throw Object.assign(new Error("Drive not found"), { status: 404, code: "DRIVE_NOT_FOUND" });
    }
    if (!driveAccess.tenantMatch) {
      throw Object.assign(new Error("Cross-tenant drive access denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }

    if (parentId) {
      const parentAccess = requireNodeAccess(this.db, parentId, actor, action, nowIso(this.clock));
      if (parentAccess.node.drive_id !== driveId) {
        throw Object.assign(new Error("Parent folder belongs to a different drive"), {
          status: 400,
          code: "DRIVE_MISMATCH",
        });
      }
      if (parentAccess.node.kind !== "folder") {
        throw Object.assign(new Error("Parent node must be a folder"), {
          status: 400,
          code: "PARENT_NOT_FOLDER",
        });
      }
      if (parentAccess.node.trashed_at) {
        throw Object.assign(new Error("Cannot write inside a trashed folder"), {
          status: 409,
          code: "PARENT_TRASHED",
        });
      }
      return { drive: driveAccess.drive, parent: parentAccess.node };
    }

    if (!driveAccess.role || !canRolePerform(driveAccess.role, action)) {
      throw Object.assign(new Error(`Insufficient drive ACL for action "${action}"`), {
        status: 403,
        code: "ACL_FORBIDDEN",
      });
    }
    return { drive: driveAccess.drive, parent: null };
  }

  #assertNameAvailable(driveId, parentId, name, excludeNodeId = null) {
    const existing = parentId
      ? this.db
          .prepare(
            `SELECT id FROM nodes
             WHERE drive_id = ? AND parent_id = ? AND name = ? AND trashed_at IS NULL AND purged_at IS NULL`,
          )
          .get(driveId, parentId, name)
      : this.db
          .prepare(
            `SELECT id FROM nodes
             WHERE drive_id = ? AND parent_id IS NULL AND name = ? AND trashed_at IS NULL AND purged_at IS NULL`,
          )
          .get(driveId, name);
    if (existing && existing.id !== excludeNodeId) {
      throw Object.assign(new Error(`A node named "${name}" already exists in this folder`), {
        status: 409,
        code: "NAME_CONFLICT",
      });
    }
  }

  createDrive(rawActor, input = {}) {
    const actor = assertActor(rawActor);
    const kind = input.kind || "personal";
    if (!["personal", "space", "org"].includes(kind)) {
      throw Object.assign(new Error("Invalid drive kind"), { status: 400, code: "INVALID_DRIVE_KIND" });
    }
    const name = validateNodeName(input.name || `${kind}-drive`);
    const quotaBytes = Number.isInteger(input.quotaBytes) && input.quotaBytes > 0
      ? input.quotaBytes
      : 10 * 1024 * 1024 * 1024;
    const driveId = input.id ? String(input.id) : `drv_${randomUUID()}`;
    const ts = nowIso(this.clock);

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO drives (id, tenant_id, owner_id, kind, name, quota_bytes, used_bytes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(driveId, actor.tenantId, actor.userId, kind, name, quotaBytes, ts, ts);

      this.#recordAudit(actor.tenantId, null, actor.userId, "drive.create", { driveId, kind, name });
      const row = this.db.prepare("SELECT * FROM drives WHERE id = ?").get(driveId);
      return formatDrive(row);
    });
  }

  listDrives(rawActor) {
    const actor = assertActor(rawActor);
    const rows = this.db
      .prepare("SELECT * FROM drives WHERE tenant_id = ? ORDER BY created_at ASC")
      .all(actor.tenantId);

    const visible = [];
    for (const row of rows) {
      if (row.owner_id === actor.userId || row.kind === "org") {
        visible.push(formatDrive(row));
        continue;
      }
      // Also surface space drives where actor holds any active node ACL.
      const hasAcl = this.db
        .prepare(
          `SELECT 1 FROM node_acl na
           JOIN nodes n ON n.id = na.node_id
           WHERE n.drive_id = ? AND na.tenant_id = ?
             AND ((na.principal_type = 'user' AND na.principal_id = ?)
               OR (na.principal_type = 'org' AND na.principal_id = ?))
           LIMIT 1`,
        )
        .get(row.id, actor.tenantId, actor.userId, actor.tenantId);
      if (hasAcl) {
        visible.push(formatDrive(row));
      }
    }
    return visible;
  }

  createFolder(rawActor, input = {}, auditMeta = {}) {
    const actor = assertActor(rawActor);
    const driveId = String(input.driveId || "").trim();
    const parentId = input.parentId ? String(input.parentId).trim() : null;
    if (!driveId) {
      throw Object.assign(new Error("driveId is required"), { status: 400, code: "MISSING_DRIVE_ID" });
    }
    const name = validateNodeName(input.name);
    this.#assertTargetParentAccess(actor, driveId, parentId, "write");

    const nodeId = `nod_${randomUUID()}`;
    const ts = nowIso(this.clock);

    return withTransaction(this.db, () => {
      this.#assertNameAvailable(driveId, parentId, name);
      this.db
        .prepare(
          `INSERT INTO nodes (
             id, tenant_id, drive_id, parent_id, kind, name, mime_type,
             current_version_id, current_version_num, size_bytes, created_by,
             trashed_at, purged_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'folder', ?, 'inode/directory', NULL, 0, 0, ?, NULL, NULL, ?, ?)`,
        )
        .run(nodeId, actor.tenantId, driveId, parentId, name, actor.userId, ts, ts);

      this.#recordAudit(
        actor.tenantId,
        nodeId,
        actor.userId,
        "folder.create",
        { driveId, parentId, name, ...auditMeta },
        auditMeta.consentId || null,
      );

      const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
      return formatNode(row, null, "owner");
    });
  }

  listNodes(rawActor, filters = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    const clauses = ["tenant_id = ?", "purged_at IS NULL"];
    const params = [actor.tenantId];

    if (!filters.includeTrashed) {
      clauses.push("trashed_at IS NULL");
    }
    if (filters.driveId) {
      const driveAccess = resolveDriveRole(this.db, String(filters.driveId), actor);
      if (!driveAccess.exists) {
        throw Object.assign(new Error("Drive not found"), { status: 404, code: "DRIVE_NOT_FOUND" });
      }
      if (!driveAccess.tenantMatch) {
        throw Object.assign(new Error("Cross-tenant drive access denied"), {
          status: 403,
          code: "TENANT_ISOLATION_DENIED",
        });
      }
      clauses.push("drive_id = ?");
      params.push(String(filters.driveId));
    }
    if (filters.parentId !== undefined) {
      if (filters.parentId === null || filters.parentId === "root" || filters.parentId === "") {
        clauses.push("parent_id IS NULL");
      } else {
        requireNodeAccess(this.db, String(filters.parentId), actor, "read", ts);
        clauses.push("parent_id = ?");
        params.push(String(filters.parentId));
      }
    }
    if (filters.kind) {
      clauses.push("kind = ?");
      params.push(String(filters.kind));
    }
    if (filters.q) {
      clauses.push("LOWER(name) LIKE ?");
      params.push(`%${String(filters.q).trim().toLowerCase()}%`);
    }

    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE ${clauses.join(" AND ")} ORDER BY kind DESC, name ASC`)
      .all(...params);

    const results = [];
    for (const row of rows) {
      const access = resolveNodeRole(this.db, row.id, actor, ts);
      if (!access.tenantMatch || !access.role || !canRolePerform(access.role, "read")) {
        continue;
      }
      const ver = row.current_version_id
        ? this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(row.current_version_id)
        : null;
      results.push(formatNode(row, ver, access.role));
    }
    return results;
  }

  getNode(rawActor, nodeId) {
    const access = requireNodeAccess(this.db, nodeId, rawActor, "read", nowIso(this.clock));
    const ver = access.node.current_version_id
      ? this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(access.node.current_version_id)
      : null;
    return formatNode(access.node, ver, access.role);
  }

  renameOrMoveNode(rawActor, nodeId, input = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "write", ts);
    const node = access.node;
    if (node.trashed_at) {
      throw Object.assign(new Error("Cannot modify a trashed node"), { status: 409, code: "NODE_TRASHED" });
    }

    const nextName = input.name !== undefined ? validateNodeName(input.name) : node.name;
    const hasParentUpdate = input.parentId !== undefined;
    const nextParentId = hasParentUpdate
      ? input.parentId
        ? String(input.parentId).trim()
        : null
      : node.parent_id;

    if (hasParentUpdate && nextParentId !== node.parent_id) {
      this.#assertTargetParentAccess(access.actor, node.drive_id, nextParentId, "write");
      // Prevent moving a folder into itself or a descendant.
      if (nextParentId === node.id) {
        throw Object.assign(new Error("Cannot move folder into itself"), {
          status: 400,
          code: "CYCLE_DETECTED",
        });
      }
      if (node.kind === "folder" && nextParentId) {
        let cursorId = nextParentId;
        const visited = new Set();
        while (cursorId && !visited.has(cursorId)) {
          visited.add(cursorId);
          if (cursorId === node.id) {
            throw Object.assign(new Error("Cannot move folder into its own descendant"), {
              status: 400,
              code: "CYCLE_DETECTED",
            });
          }
          const parentRow = this.db
            .prepare("SELECT parent_id FROM nodes WHERE id = ? AND tenant_id = ?")
            .get(cursorId, access.actor.tenantId);
          cursorId = parentRow?.parent_id || null;
        }
      }
    }

    return withTransaction(this.db, () => {
      this.#assertNameAvailable(node.drive_id, nextParentId, nextName, node.id);
      this.db
        .prepare("UPDATE nodes SET name = ?, parent_id = ?, updated_at = ? WHERE id = ?")
        .run(nextName, nextParentId, ts, node.id);
      this.#recordAudit(access.actor.tenantId, node.id, access.actor.userId, "node.update", {
        name: nextName,
        parentId: nextParentId,
      });
      const updated = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(node.id);
      const ver = updated.current_version_id
        ? this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(updated.current_version_id)
        : null;
      return formatNode(updated, ver, access.role);
    });
  }

  trashNode(rawActor, nodeId, auditMeta = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "trash", ts);
    return withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE nodes SET trashed_at = COALESCE(trashed_at, ?), updated_at = ? WHERE id = ?")
        .run(ts, ts, access.node.id);
      this.#recordAudit(
        access.actor.tenantId,
        access.node.id,
        access.actor.userId,
        "node.trash",
        { ...auditMeta },
        auditMeta.consentId || null,
      );
      const updated = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(access.node.id);
      return formatNode(updated, null, access.role);
    });
  }

  deleteNode(rawActor, nodeId, auditMeta = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "delete", ts);
    return withTransaction(this.db, () => {
      // Tombstone purged_at so immutable file_versions and audit_events remain intact while node becomes 404.
      this.db
        .prepare(
          "UPDATE nodes SET purged_at = ?, trashed_at = COALESCE(trashed_at, ?), updated_at = ? WHERE id = ?",
        )
        .run(ts, ts, ts, access.node.id);
      this.db
        .prepare(
          "UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?), revoked_by = COALESCE(revoked_by, ?) WHERE node_id = ?",
        )
        .run(ts, access.actor.userId, access.node.id);
      this.#recordAudit(
        access.actor.tenantId,
        access.node.id,
        access.actor.userId,
        "node.delete",
        { ...auditMeta },
        auditMeta.consentId || null,
      );
      return { deleted: true, nodeId: access.node.id, purgedAt: ts };
    });
  }

  async uploadFile(rawActor, input = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);

    const contentBuffer = Buffer.isBuffer(input.content)
      ? input.content
      : typeof input.contentBase64 === "string"
        ? Buffer.from(input.contentBase64, "base64")
        : typeof input.content === "string"
          ? Buffer.from(input.content, "utf8")
          : null;

    if (!contentBuffer) {
      throw Object.assign(new Error("File content or contentBase64 is required"), {
        status: 400,
        code: "MISSING_CONTENT",
      });
    }

    const actualSha256 = sha256Hex(contentBuffer);
    if (input.expectedSha256 && actualSha256 !== String(input.expectedSha256).toLowerCase()) {
      throw Object.assign(
        new Error(`SHA-256 checksum mismatch (expected ${input.expectedSha256}, got ${actualSha256})`),
        { status: 400, code: "CHECKSUM_MISMATCH" },
      );
    }

    let existingNode = null;
    let driveId = input.driveId ? String(input.driveId).trim() : "";
    let parentId = input.parentId ? String(input.parentId).trim() : null;
    let fileName = input.name !== undefined ? validateNodeName(input.name) : null;
    const mimeType = String(input.mimeType || "application/octet-stream").trim();

    if (input.nodeId) {
      const access = requireNodeAccess(this.db, String(input.nodeId), actor, "write", ts);
      existingNode = access.node;
      if (existingNode.kind !== "file") {
        throw Object.assign(new Error("Target node is a folder, not a file"), {
          status: 400,
          code: "NOT_A_FILE",
        });
      }
      if (existingNode.trashed_at) {
        throw Object.assign(new Error("Cannot upload new version to trashed file"), {
          status: 409,
          code: "NODE_TRASHED",
        });
      }
      driveId = existingNode.drive_id;
      parentId = existingNode.parent_id;
      fileName = fileName || existingNode.name;
    } else {
      if (!driveId) {
        throw Object.assign(new Error("driveId or nodeId is required"), {
          status: 400,
          code: "MISSING_DRIVE_ID",
        });
      }
      if (!fileName) {
        throw Object.assign(new Error("File name is required"), { status: 400, code: "INVALID_NAME" });
      }
      this.#assertTargetParentAccess(actor, driveId, parentId, "write");
    }

    const objectKey = this.objectStore.objectKeyForDigest(actor.tenantId, actualSha256);
    await this.objectStore.putObject(objectKey, contentBuffer, { contentType: mimeType });

    return this.#commitFileVersionTransaction({
      actor,
      driveId,
      parentId,
      existingNodeId: existingNode?.id || null,
      fileName,
      mimeType,
      blobSha256: actualSha256,
      objectKey,
      sizeBytes: contentBuffer.length,
      ts,
      action: existingNode ? "file.version.upload" : "file.create",
    });
  }

  #commitFileVersionTransaction({
    actor,
    driveId,
    parentId,
    existingNodeId,
    fileName,
    mimeType,
    blobSha256,
    objectKey,
    sizeBytes,
    ts,
    action,
    extraAudit = {},
  }) {
    return withTransaction(this.db, () => {
      let nodeId = existingNodeId;
      let nextVersionNum = 1;
      let prevSizeBytes = 0;

      if (!nodeId) {
        // Check if an active file with same name already exists when uploading by driveId+parentId+name.
        const existingByName = parentId
          ? this.db
              .prepare(
                `SELECT * FROM nodes
                 WHERE drive_id = ? AND parent_id = ? AND name = ? AND trashed_at IS NULL AND purged_at IS NULL`,
              )
              .get(driveId, parentId, fileName)
          : this.db
              .prepare(
                `SELECT * FROM nodes
                 WHERE drive_id = ? AND parent_id IS NULL AND name = ? AND trashed_at IS NULL AND purged_at IS NULL`,
              )
              .get(driveId, fileName);

        if (existingByName) {
          if (existingByName.kind !== "file") {
            throw Object.assign(new Error(`A folder named "${fileName}" already exists`), {
              status: 409,
              code: "NAME_CONFLICT",
            });
          }
          nodeId = existingByName.id;
          prevSizeBytes = existingByName.size_bytes;
        }
      } else {
        const currentNode = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
        prevSizeBytes = currentNode ? currentNode.size_bytes : 0;
      }

      if (nodeId) {
        const maxRow = this.db
          .prepare("SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM file_versions WHERE node_id = ?")
          .get(nodeId);
        nextVersionNum = (maxRow?.max_ver || 0) + 1;
      } else {
        nodeId = `nod_${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO nodes (
               id, tenant_id, drive_id, parent_id, kind, name, mime_type,
               current_version_id, current_version_num, size_bytes, created_by,
               trashed_at, purged_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'file', ?, ?, NULL, 0, 0, ?, NULL, NULL, ?, ?)`,
          )
          .run(nodeId, actor.tenantId, driveId, parentId, fileName, mimeType, actor.userId, ts, ts);
      }

      const versionId = `ver_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO file_versions (
             id, tenant_id, node_id, version_num, blob_sha256, object_key,
             size_bytes, mime_type, scan_status, restored_from_version_id, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'clean', NULL, ?, ?)`,
        )
        .run(
          versionId,
          actor.tenantId,
          nodeId,
          nextVersionNum,
          blobSha256,
          objectKey,
          sizeBytes,
          mimeType,
          actor.userId,
          ts,
        );

      this.db
        .prepare(
          `UPDATE nodes
           SET current_version_id = ?, current_version_num = ?, size_bytes = ?, mime_type = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(versionId, nextVersionNum, sizeBytes, mimeType, ts, nodeId);

      const deltaBytes = sizeBytes - prevSizeBytes;
      if (deltaBytes !== 0) {
        this.db
          .prepare("UPDATE drives SET used_bytes = MAX(0, used_bytes + ?), updated_at = ? WHERE id = ?")
          .run(deltaBytes, ts, driveId);
      }

      this.#recordAudit(actor.tenantId, nodeId, actor.userId, action, {
        versionId,
        versionNum: nextVersionNum,
        blobSha256,
        sizeBytes,
        ...extraAudit,
      });

      const nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
      const versionRow = this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(versionId);
      return {
        node: formatNode(nodeRow, versionRow, "owner"),
        version: formatVersion(versionRow),
      };
    });
  }

  listVersions(rawActor, nodeId) {
    const access = requireNodeAccess(this.db, nodeId, rawActor, "read", nowIso(this.clock));
    if (access.node.kind !== "file") {
      throw Object.assign(new Error("Folders do not have file versions"), {
        status: 400,
        code: "NOT_A_FILE",
      });
    }
    const rows = this.db
      .prepare("SELECT * FROM file_versions WHERE node_id = ? AND tenant_id = ? ORDER BY version_num DESC")
      .all(nodeId, access.actor.tenantId);
    return rows.map(formatVersion);
  }

  async downloadFile(rawActor, nodeId, options = {}) {
    const access = requireNodeAccess(this.db, nodeId, rawActor, "read", nowIso(this.clock));
    if (access.node.kind !== "file") {
      throw Object.assign(new Error("Cannot download a folder"), { status: 400, code: "NOT_A_FILE" });
    }
    const versionRow = options.versionNum
      ? this.db
          .prepare("SELECT * FROM file_versions WHERE node_id = ? AND tenant_id = ? AND version_num = ?")
          .get(nodeId, access.actor.tenantId, Number(options.versionNum))
      : this.db
          .prepare("SELECT * FROM file_versions WHERE id = ? AND tenant_id = ?")
          .get(access.node.current_version_id, access.actor.tenantId);

    if (!versionRow) {
      throw Object.assign(new Error("File version not found"), {
        status: 404,
        code: "VERSION_NOT_FOUND",
      });
    }
    if (versionRow.scan_status === "quarantined") {
      throw Object.assign(new Error("Quarantined file version cannot be downloaded"), {
        status: 403,
        code: "QUARANTINED_BLOB",
      });
    }

    const content = await this.objectStore.getObject(versionRow.object_key);
    if (sha256Hex(content) !== versionRow.blob_sha256) {
      throw Object.assign(new Error("Stored blob integrity verification failed"), {
        status: 500,
        code: "BLOB_INTEGRITY_ERROR",
      });
    }
    return {
      node: formatNode(access.node, versionRow, access.role),
      version: formatVersion(versionRow),
      content,
    };
  }

  restoreVersion(rawActor, nodeId, target = {}, auditMeta = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "restore", ts);
    if (access.node.kind !== "file") {
      throw Object.assign(new Error("Cannot restore version on a folder"), {
        status: 400,
        code: "NOT_A_FILE",
      });
    }
    if (access.node.trashed_at) {
      throw Object.assign(new Error("Cannot restore version on a trashed file"), {
        status: 409,
        code: "NODE_TRASHED",
      });
    }

    const targetVersion = target.versionId
      ? this.db
          .prepare("SELECT * FROM file_versions WHERE id = ? AND node_id = ? AND tenant_id = ?")
          .get(String(target.versionId), nodeId, access.actor.tenantId)
      : this.db
          .prepare("SELECT * FROM file_versions WHERE node_id = ? AND tenant_id = ? AND version_num = ?")
          .get(nodeId, access.actor.tenantId, Number(target.versionNum));

    if (!targetVersion) {
      throw Object.assign(new Error("Target version not found"), {
        status: 404,
        code: "VERSION_NOT_FOUND",
      });
    }

    return withTransaction(this.db, () => {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(version_num), 0) AS max_ver FROM file_versions WHERE node_id = ?")
        .get(nodeId);
      const nextVersionNum = (maxRow?.max_ver || 0) + 1;
      const newVersionId = `ver_${randomUUID()}`;

      this.db
        .prepare(
          `INSERT INTO file_versions (
             id, tenant_id, node_id, version_num, blob_sha256, object_key,
             size_bytes, mime_type, scan_status, restored_from_version_id, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newVersionId,
          access.actor.tenantId,
          nodeId,
          nextVersionNum,
          targetVersion.blob_sha256,
          targetVersion.object_key,
          targetVersion.size_bytes,
          targetVersion.mime_type,
          targetVersion.scan_status,
          targetVersion.id,
          access.actor.userId,
          ts,
        );

      this.db
        .prepare(
          `UPDATE nodes
           SET current_version_id = ?, current_version_num = ?, size_bytes = ?, mime_type = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          newVersionId,
          nextVersionNum,
          targetVersion.size_bytes,
          targetVersion.mime_type,
          ts,
          nodeId,
        );

      this.#recordAudit(
        access.actor.tenantId,
        nodeId,
        access.actor.userId,
        "file.version.restore",
        {
          restoredFromVersionId: targetVersion.id,
          restoredFromVersionNum: targetVersion.version_num,
          newVersionId,
          newVersionNum: nextVersionNum,
          ...auditMeta,
        },
        auditMeta.consentId || null,
      );

      const nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId);
      const newVersionRow = this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(newVersionId);
      return {
        node: formatNode(nodeRow, newVersionRow, access.role),
        version: formatVersion(newVersionRow),
      };
    });
  }

  // --- Fine-Grained ACLs ---

  listAcl(rawActor, nodeId) {
    const access = requireNodeAccess(this.db, nodeId, rawActor, "read", nowIso(this.clock));
    const rows = this.db
      .prepare("SELECT * FROM node_acl WHERE node_id = ? AND tenant_id = ? ORDER BY created_at ASC")
      .all(nodeId, access.actor.tenantId);
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      nodeId: r.node_id,
      principalType: r.principal_type,
      principalId: r.principal_id,
      role: r.role,
      grantedBy: r.granted_by,
      expiresAt: r.expires_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  grantAcl(rawActor, nodeId, input = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "acl_manage", ts);
    const principalType = String(input.principalType || "user").trim();
    const principalId = String(input.principalId || "").trim();
    const role = String(input.role || "").trim();
    const expiresAt = input.expiresAt ? String(input.expiresAt) : null;

    if (!["user", "group", "org"].includes(principalType)) {
      throw Object.assign(new Error("Invalid principalType"), { status: 400, code: "INVALID_PRINCIPAL" });
    }
    if (!principalId) {
      throw Object.assign(new Error("principalId is required"), { status: 400, code: "INVALID_PRINCIPAL" });
    }
    if (!isValidRole(role)) {
      throw Object.assign(new Error(`Role must be one of: ${ACL_ROLES.join(", ")}`), {
        status: 400,
        code: "INVALID_ROLE",
      });
    }

    return withTransaction(this.db, () => {
      const aclId = `acl_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO node_acl (id, tenant_id, node_id, principal_type, principal_id, role, granted_by, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (node_id, principal_type, principal_id)
           DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
        )
        .run(
          aclId,
          access.actor.tenantId,
          nodeId,
          principalType,
          principalId,
          role,
          access.actor.userId,
          expiresAt,
          ts,
          ts,
        );

      this.#recordAudit(access.actor.tenantId, nodeId, access.actor.userId, "acl.grant", {
        principalType,
        principalId,
        role,
        expiresAt,
      });

      return this.listAcl(access.actor, nodeId);
    });
  }

  revokeAcl(rawActor, nodeId, principalType, principalId) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "acl_manage", ts);
    return withTransaction(this.db, () => {
      this.db
        .prepare(
          "DELETE FROM node_acl WHERE node_id = ? AND tenant_id = ? AND principal_type = ? AND principal_id = ?",
        )
        .run(nodeId, access.actor.tenantId, principalType, principalId);
      this.#recordAudit(access.actor.tenantId, nodeId, access.actor.userId, "acl.revoke", {
        principalType,
        principalId,
      });
      return this.listAcl(access.actor, nodeId);
    });
  }

  // --- Expiring & Revocable Share Links ---

  createShareLink(rawActor, nodeId, input = {}, auditMeta = {}) {
    const ts = nowIso(this.clock);
    const access = requireNodeAccess(this.db, nodeId, rawActor, "share_manage", ts);
    if (access.node.trashed_at) {
      throw Object.assign(new Error("Cannot share a trashed node"), { status: 409, code: "NODE_TRASHED" });
    }

    const role = input.role ? String(input.role) : "viewer";
    if (!["viewer", "editor"].includes(role)) {
      throw Object.assign(new Error("Share link role must be viewer or editor"), {
        status: 400,
        code: "INVALID_ROLE",
      });
    }
    const allowDownload = input.allowDownload !== false;
    const ttlSeconds = Number.isFinite(input.expiresInSeconds)
      ? Number(input.expiresInSeconds)
      : DEFAULT_SHARE_TTL_SECONDS;
    if (!input.expiresAt && ttlSeconds <= 0) {
      throw Object.assign(new Error("expiresInSeconds must be positive"), {
        status: 400,
        code: "INVALID_EXPIRY",
      });
    }
    const expiresAt = input.expiresAt
      ? String(input.expiresAt)
      : new Date(Date.parse(ts) + ttlSeconds * 1000).toISOString();

    const rawToken = `qdrv_${randomBytes(24).toString("base64url")}`;
    const tokenHash = sha256Hex(rawToken);
    const passwordHash = input.password ? hashPassword(String(input.password)) : null;
    const shareId = `shr_${randomUUID()}`;

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO share_links (
             id, tenant_id, node_id, token_hash, role, allow_download,
             password_hash, expires_at, revoked_at, revoked_by, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          shareId,
          access.actor.tenantId,
          nodeId,
          tokenHash,
          role,
          allowDownload ? 1 : 0,
          passwordHash,
          expiresAt,
          access.actor.userId,
          ts,
        );

      this.#recordAudit(
        access.actor.tenantId,
        nodeId,
        access.actor.userId,
        "share.create",
        { shareId, role, allowDownload, expiresAt, ...auditMeta },
        auditMeta.consentId || null,
      );

      const row = this.db.prepare("SELECT * FROM share_links WHERE id = ?").get(shareId);
      return {
        share: formatShareLink(row),
        token: rawToken,
      };
    });
  }

  listShareLinks(rawActor, nodeId) {
    const access = requireNodeAccess(this.db, nodeId, rawActor, "read", nowIso(this.clock));
    const rows = this.db
      .prepare("SELECT * FROM share_links WHERE node_id = ? AND tenant_id = ? ORDER BY created_at DESC")
      .all(nodeId, access.actor.tenantId);
    return rows.map(formatShareLink);
  }

  revokeShareLink(rawActor, shareId, auditMeta = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    const row = this.db.prepare("SELECT * FROM share_links WHERE id = ?").get(shareId);
    if (!row) {
      throw Object.assign(new Error("Share link not found"), { status: 404, code: "SHARE_NOT_FOUND" });
    }
    if (row.tenant_id !== actor.tenantId) {
      throw Object.assign(new Error("Cross-tenant share revocation denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }
    requireNodeAccess(this.db, row.node_id, actor, "share_manage", ts);

    return withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE share_links SET revoked_at = COALESCE(revoked_at, ?), revoked_by = COALESCE(revoked_by, ?) WHERE id = ?")
        .run(ts, actor.userId, shareId);
      this.#recordAudit(
        actor.tenantId,
        row.node_id,
        actor.userId,
        "share.revoke",
        { shareId, ...auditMeta },
        auditMeta.consentId || null,
      );
      const updated = this.db.prepare("SELECT * FROM share_links WHERE id = ?").get(shareId);
      return formatShareLink(updated);
    });
  }

  async resolveShareLink(rawToken, options = {}) {
    if (!rawToken || typeof rawToken !== "string") {
      throw Object.assign(new Error("Share token is required"), { status: 400, code: "MISSING_TOKEN" });
    }
    const ts = nowIso(this.clock);
    const tokenHash = sha256Hex(rawToken.trim());
    const row = this.db.prepare("SELECT * FROM share_links WHERE token_hash = ?").get(tokenHash);
    if (!row) {
      throw Object.assign(new Error("Share link not found"), { status: 404, code: "SHARE_NOT_FOUND" });
    }
    if (row.revoked_at) {
      throw Object.assign(new Error("Share link has been revoked"), { status: 410, code: "SHARE_REVOKED" });
    }
    if (row.expires_at <= ts) {
      throw Object.assign(new Error("Share link has expired"), { status: 410, code: "SHARE_EXPIRED" });
    }

    if (row.password_hash) {
      if (!options.password) {
        throw Object.assign(new Error("Share password required"), {
          status: 401,
          code: "SHARE_PASSWORD_REQUIRED",
        });
      }
      if (!verifyPassword(String(options.password), row.password_hash)) {
        throw Object.assign(new Error("Invalid share password"), {
          status: 403,
          code: "INVALID_SHARE_PASSWORD",
        });
      }
    }

    const node = this.db
      .prepare("SELECT * FROM nodes WHERE id = ? AND tenant_id = ? AND trashed_at IS NULL AND purged_at IS NULL")
      .get(row.node_id, row.tenant_id);
    if (!node) {
      throw Object.assign(new Error("Shared file or folder is unavailable"), {
        status: 404,
        code: "NODE_NOT_FOUND",
      });
    }

    const version = node.current_version_id
      ? this.db.prepare("SELECT * FROM file_versions WHERE id = ?").get(node.current_version_id)
      : null;

    let content = null;
    if (options.download) {
      if (row.allow_download !== 1) {
        throw Object.assign(new Error("Downloads are disabled for this share link"), {
          status: 403,
          code: "DOWNLOAD_DISABLED",
        });
      }
      if (node.kind !== "file" || !version) {
        throw Object.assign(new Error("Shared node has no downloadable blob"), {
          status: 400,
          code: "NOT_A_FILE",
        });
      }
      content = await this.objectStore.getObject(version.object_key);
      if (sha256Hex(content) !== version.blob_sha256) {
        throw Object.assign(new Error("Stored blob integrity verification failed"), {
          status: 500,
          code: "BLOB_INTEGRITY_ERROR",
        });
      }
    }

    return {
      share: formatShareLink(row),
      node: formatNode(node, version, row.role),
      version: formatVersion(version),
      content,
    };
  }

  // --- Resumable Chunked Upload Sessions (init -> part -> complete / abort) ---

  async initUpload(rawActor, input = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    let driveId = input.driveId ? String(input.driveId).trim() : "";
    let parentId = input.parentId ? String(input.parentId).trim() : null;
    let nodeId = input.nodeId ? String(input.nodeId).trim() : null;
    let fileName = input.fileName || input.name;

    if (nodeId) {
      const access = requireNodeAccess(this.db, nodeId, actor, "write", ts);
      if (access.node.kind !== "file") {
        throw Object.assign(new Error("Upload target node must be a file"), {
          status: 400,
          code: "NOT_A_FILE",
        });
      }
      if (access.node.trashed_at) {
        throw Object.assign(new Error("Cannot upload to trashed file"), {
          status: 409,
          code: "NODE_TRASHED",
        });
      }
      driveId = access.node.drive_id;
      parentId = access.node.parent_id;
      fileName = fileName ? validateNodeName(fileName) : access.node.name;
    } else {
      if (!driveId) {
        throw Object.assign(new Error("driveId or nodeId is required"), {
          status: 400,
          code: "MISSING_DRIVE_ID",
        });
      }
      fileName = validateNodeName(fileName);
      this.#assertTargetParentAccess(actor, driveId, parentId, "write");
    }

    const expectedSizeBytes =
      input.expectedSizeBytes !== undefined && input.expectedSizeBytes !== null
        ? Number(input.expectedSizeBytes)
        : null;
    if (expectedSizeBytes !== null && (!Number.isInteger(expectedSizeBytes) || expectedSizeBytes < 0)) {
      throw Object.assign(new Error("expectedSizeBytes must be a non-negative integer"), {
        status: 400,
        code: "INVALID_SIZE",
      });
    }

    const expectedSha256 = input.expectedSha256 ? String(input.expectedSha256).toLowerCase().trim() : null;
    if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw Object.assign(new Error("expectedSha256 must be a 64-char hex SHA-256 digest"), {
        status: 400,
        code: "INVALID_SHA256",
      });
    }

    const chunkSizeBytes =
      Number.isInteger(input.chunkSizeBytes) && input.chunkSizeBytes > 0
        ? input.chunkSizeBytes
        : 5 * 1024 * 1024;
    const ttlSeconds =
      Number.isFinite(input.expiresInSeconds) && Number(input.expiresInSeconds) > 0
        ? Number(input.expiresInSeconds)
        : DEFAULT_UPLOAD_TTL_SECONDS;
    const expiresAt = new Date(Date.parse(ts) + ttlSeconds * 1000).toISOString();
    const mimeType = String(input.mimeType || "application/octet-stream").trim();
    const uploadId = `upl_${randomUUID()}`;

    const mp = await this.objectStore.initMultipart({
      tenantId: actor.tenantId,
      uploadId,
      contentType: mimeType,
    });

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO upload_sessions (
             id, tenant_id, drive_id, parent_id, node_id, file_name, mime_type,
             expected_size_bytes, expected_sha256, chunk_size_bytes, status,
             storage_upload_id, object_key, created_by, expires_at,
             completed_version_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'initiated', ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          uploadId,
          actor.tenantId,
          driveId,
          parentId,
          nodeId,
          fileName,
          mimeType,
          expectedSizeBytes,
          expectedSha256,
          chunkSizeBytes,
          mp.storageUploadId,
          mp.stagingPrefix || null,
          actor.userId,
          expiresAt,
          ts,
          ts,
        );

      this.#recordAudit(actor.tenantId, nodeId, actor.userId, "upload.init", {
        uploadId,
        fileName,
        expectedSizeBytes,
        expectedSha256,
      });

      const row = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
      return formatUploadSession(row, []);
    });
  }

  getUploadSession(rawActor, uploadId) {
    const actor = assertActor(rawActor);
    const row = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
    if (!row) {
      throw Object.assign(new Error("Upload session not found"), {
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      });
    }
    if (row.tenant_id !== actor.tenantId) {
      throw Object.assign(new Error("Cross-tenant upload access denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }
    const parts = this.db
      .prepare("SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number ASC")
      .all(uploadId);
    return formatUploadSession(row, parts);
  }

  async uploadPart(rawActor, uploadId, partNumberInput, input = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    const partNumber = Number(partNumberInput);
    if (!Number.isInteger(partNumber) || partNumber < 1) {
      throw Object.assign(new Error("partNumber must be a positive integer"), {
        status: 400,
        code: "INVALID_PART_NUMBER",
      });
    }

    const session = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
    if (!session) {
      throw Object.assign(new Error("Upload session not found"), {
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      });
    }
    if (session.tenant_id !== actor.tenantId) {
      throw Object.assign(new Error("Cross-tenant upload access denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }
    if (session.created_by !== actor.userId) {
      this.#assertTargetParentAccess(actor, session.drive_id, session.parent_id, "write");
    }
    if (session.status === "aborted") {
      throw Object.assign(new Error("Upload session has been aborted"), {
        status: 409,
        code: "UPLOAD_ABORTED",
      });
    }
    if (session.status === "completed") {
      throw Object.assign(new Error("Upload session is already completed"), {
        status: 409,
        code: "UPLOAD_COMPLETED",
      });
    }
    if (session.expires_at <= ts) {
      throw Object.assign(new Error("Upload session has expired"), {
        status: 410,
        code: "UPLOAD_EXPIRED",
      });
    }

    const dataBuffer = Buffer.isBuffer(input.data)
      ? input.data
      : typeof input.dataBase64 === "string"
        ? Buffer.from(input.dataBase64, "base64")
        : typeof input.data === "string"
          ? Buffer.from(input.data, "utf8")
          : null;
    if (!dataBuffer) {
      throw Object.assign(new Error("Part data or dataBase64 is required"), {
        status: 400,
        code: "MISSING_PART_DATA",
      });
    }

    const actualPartSha = sha256Hex(dataBuffer);
    if (input.partSha256 && actualPartSha !== String(input.partSha256).toLowerCase()) {
      throw Object.assign(
        new Error(`Part ${partNumber} SHA-256 mismatch (expected ${input.partSha256}, got ${actualPartSha})`),
        { status: 400, code: "CHECKSUM_MISMATCH" },
      );
    }

    const storedPart = await this.objectStore.putPart({
      tenantId: actor.tenantId,
      uploadId,
      storageUploadId: session.storage_upload_id,
      objectKey: session.object_key,
      partNumber,
      data: dataBuffer,
    });

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO upload_parts (upload_id, tenant_id, part_number, size_bytes, sha256, etag, object_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (upload_id, part_number)
           DO UPDATE SET size_bytes = excluded.size_bytes, sha256 = excluded.sha256, etag = excluded.etag, object_key = excluded.object_key, created_at = excluded.created_at`,
        )
        .run(
          uploadId,
          actor.tenantId,
          partNumber,
          storedPart.sizeBytes,
          storedPart.sha256,
          storedPart.etag,
          storedPart.objectKey,
          ts,
        );

      this.db
        .prepare("UPDATE upload_sessions SET status = 'uploading', updated_at = ? WHERE id = ?")
        .run(ts, uploadId);

      const parts = this.db
        .prepare("SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number ASC")
        .all(uploadId);
      const updated = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
      return {
        part: {
          partNumber,
          sizeBytes: storedPart.sizeBytes,
          sha256: storedPart.sha256,
          etag: storedPart.etag,
        },
        session: formatUploadSession(updated, parts),
      };
    });
  }

  async completeUpload(rawActor, uploadId, input = {}) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    const session = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
    if (!session) {
      throw Object.assign(new Error("Upload session not found"), {
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      });
    }
    if (session.tenant_id !== actor.tenantId) {
      throw Object.assign(new Error("Cross-tenant upload access denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }
    if (session.status === "aborted") {
      throw Object.assign(new Error("Upload session has been aborted"), {
        status: 409,
        code: "UPLOAD_ABORTED",
      });
    }
    if (session.status === "completed") {
      throw Object.assign(new Error("Upload session is already completed"), {
        status: 409,
        code: "UPLOAD_COMPLETED",
      });
    }
    if (session.expires_at <= ts) {
      throw Object.assign(new Error("Upload session has expired"), {
        status: 410,
        code: "UPLOAD_EXPIRED",
      });
    }

    const parts = this.db
      .prepare("SELECT * FROM upload_parts WHERE upload_id = ? ORDER BY part_number ASC")
      .all(uploadId);
    if (parts.length === 0) {
      throw Object.assign(new Error("Cannot complete upload with zero parts"), {
        status: 400,
        code: "INCOMPLETE_PARTS",
      });
    }

    // Verify contiguous part numbers 1..N.
    for (let i = 0; i < parts.length; i += 1) {
      if (parts[i].part_number !== i + 1) {
        throw Object.assign(new Error(`Missing upload part ${i + 1}`), {
          status: 400,
          code: "INCOMPLETE_PARTS",
        });
      }
    }

    const totalSize = parts.reduce((acc, p) => acc + p.size_bytes, 0);
    if (session.expected_size_bytes !== null && totalSize !== session.expected_size_bytes) {
      throw Object.assign(
        new Error(`Upload size mismatch (expected ${session.expected_size_bytes}, got ${totalSize})`),
        { status: 400, code: "SIZE_MISMATCH" },
      );
    }

    const expectedSha256 = input.expectedSha256
      ? String(input.expectedSha256).toLowerCase().trim()
      : session.expected_sha256;

    const completedObj = await this.objectStore.completeMultipart({
      tenantId: actor.tenantId,
      uploadId,
      storageUploadId: session.storage_upload_id,
      objectKey: session.object_key,
      parts: parts.map((p) => ({
        partNumber: p.part_number,
        sizeBytes: p.size_bytes,
        sha256: p.sha256,
        etag: p.etag,
        objectKey: p.object_key,
      })),
      expectedSha256,
    });

    const committed = this.#commitFileVersionTransaction({
      actor,
      driveId: session.drive_id,
      parentId: session.parent_id,
      existingNodeId: session.node_id,
      fileName: session.file_name,
      mimeType: session.mime_type,
      blobSha256: completedObj.sha256,
      objectKey: completedObj.objectKey,
      sizeBytes: completedObj.sizeBytes,
      ts,
      action: "upload.complete",
      extraAudit: { uploadId, partCount: parts.length },
    });

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE upload_sessions
           SET status = 'completed', object_key = ?, completed_version_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(completedObj.objectKey, committed.version.id, ts, uploadId);
    });

    const finalSession = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
    return {
      session: formatUploadSession(finalSession, parts),
      node: committed.node,
      version: committed.version,
    };
  }

  async abortUpload(rawActor, uploadId) {
    const actor = assertActor(rawActor);
    const ts = nowIso(this.clock);
    const session = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
    if (!session) {
      throw Object.assign(new Error("Upload session not found"), {
        status: 404,
        code: "UPLOAD_NOT_FOUND",
      });
    }
    if (session.tenant_id !== actor.tenantId) {
      throw Object.assign(new Error("Cross-tenant upload access denied"), {
        status: 403,
        code: "TENANT_ISOLATION_DENIED",
      });
    }
    if (session.status === "completed") {
      throw Object.assign(new Error("Cannot abort an already completed upload"), {
        status: 409,
        code: "UPLOAD_COMPLETED",
      });
    }

    await this.objectStore.abortMultipart({
      tenantId: actor.tenantId,
      uploadId,
      storageUploadId: session.storage_upload_id,
      objectKey: session.object_key,
    });

    return withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE id = ?")
        .run(ts, uploadId);
      this.#recordAudit(actor.tenantId, session.node_id, actor.userId, "upload.abort", { uploadId });
      const updated = this.db.prepare("SELECT * FROM upload_sessions WHERE id = ?").get(uploadId);
      return formatUploadSession(updated, []);
    });
  }
}
