/**
 * Fail-Closed Tenant Isolation, Inherited Node ACLs & Share Link Verification (ADR-025).
 *
 * Role hierarchy (strictly ordered):
 *   viewer (1) < editor (2) < owner (3)
 */

export const ACL_ROLES = Object.freeze(["viewer", "editor", "owner"]);

export const ROLE_RANK = Object.freeze({
  viewer: 1,
  editor: 2,
  owner: 3,
});

const ACTION_MIN_ROLE = Object.freeze({
  read: "viewer",
  write: "editor",
  restore: "editor",
  trash: "editor",
  acl_manage: "owner",
  share_manage: "owner",
  delete: "owner",
});

export function assertActor(actor) {
  if (!actor || typeof actor !== "object") {
    throw Object.assign(new Error("Authentication identity required"), {
      status: 401,
      code: "MISSING_IDENTITY",
    });
  }
  const tenantId = typeof actor.tenantId === "string" ? actor.tenantId.trim() : "";
  const userId = typeof actor.userId === "string" ? actor.userId.trim() : "";
  if (!tenantId || !userId) {
    throw Object.assign(new Error("Both tenantId and userId are required (fail-closed)"), {
      status: 401,
      code: "MISSING_TENANT_OR_USER",
    });
  }
  const groups = Array.isArray(actor.groups)
    ? actor.groups.filter((g) => typeof g === "string" && g.trim())
    : [];
  const scopes = Array.isArray(actor.scopes)
    ? actor.scopes.filter((s) => typeof s === "string" && s.trim())
    : [];
  return { tenantId, userId, groups, scopes };
}

export function isValidRole(role) {
  return Object.hasOwn(ROLE_RANK, role);
}

export function canRolePerform(role, action) {
  if (!role || !isValidRole(role)) return false;
  const minRole = ACTION_MIN_ROLE[action];
  if (!minRole) return false;
  return ROLE_RANK[role] >= ROLE_RANK[minRole];
}

export function resolveDriveRole(db, driveId, actor) {
  const drive = db.prepare("SELECT * FROM drives WHERE id = ?").get(driveId);
  if (!drive) {
    return { exists: false, tenantMatch: false, role: null, drive: null };
  }
  if (drive.tenant_id !== actor.tenantId) {
    return { exists: true, tenantMatch: false, role: null, drive: null };
  }
  if (drive.owner_id === actor.userId) {
    return { exists: true, tenantMatch: true, role: "owner", drive };
  }
  if (drive.kind === "org") {
    return { exists: true, tenantMatch: true, role: "viewer", drive };
  }
  return { exists: true, tenantMatch: true, role: null, drive };
}

export function resolveNodeRole(db, nodeId, actor, nowIso = new Date().toISOString()) {
  const node = db
    .prepare("SELECT * FROM nodes WHERE id = ? AND purged_at IS NULL")
    .get(nodeId);

  if (!node) {
    return { exists: false, tenantMatch: false, role: null, node: null };
  }
  if (node.tenant_id !== actor.tenantId) {
    return { exists: true, tenantMatch: false, role: null, node: null };
  }

  const drive = db.prepare("SELECT * FROM drives WHERE id = ?").get(node.drive_id);
  if (drive && drive.tenant_id === actor.tenantId && drive.owner_id === actor.userId) {
    return { exists: true, tenantMatch: true, role: "owner", node, drive };
  }
  if (node.created_by === actor.userId) {
    return { exists: true, tenantMatch: true, role: "owner", node, drive };
  }

  // Walk node -> ancestor chain within the same tenant to compute inherited ACLs.
  let bestRank = 0;
  let bestRole = null;
  const visited = new Set();
  let cursor = node;

  const aclStmt = db.prepare(
    `SELECT principal_type, principal_id, role, expires_at
     FROM node_acl
     WHERE node_id = ? AND tenant_id = ?`,
  );
  const parentStmt = db.prepare(
    "SELECT * FROM nodes WHERE id = ? AND tenant_id = ? AND purged_at IS NULL",
  );

  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (cursor.created_by === actor.userId && ROLE_RANK.owner > bestRank) {
      bestRank = ROLE_RANK.owner;
      bestRole = "owner";
      break;
    }

    const grants = aclStmt.all(cursor.id, actor.tenantId);
    for (const grant of grants) {
      if (grant.expires_at && grant.expires_at <= nowIso) {
        continue;
      }
      const matches =
        (grant.principal_type === "user" && grant.principal_id === actor.userId) ||
        (grant.principal_type === "org" && grant.principal_id === actor.tenantId) ||
        (grant.principal_type === "group" && actor.groups.includes(grant.principal_id));
      if (!matches) continue;
      const rank = ROLE_RANK[grant.role] ?? 0;
      if (rank > bestRank) {
        bestRank = rank;
        bestRole = grant.role;
      }
    }

    if (!cursor.parent_id) break;
    cursor = parentStmt.get(cursor.parent_id, actor.tenantId);
  }

  return { exists: true, tenantMatch: true, role: bestRole, node, drive };
}

export function requireNodeAccess(db, nodeId, rawActor, action, nowIso = new Date().toISOString()) {
  const actor = assertActor(rawActor);
  const access = resolveNodeRole(db, nodeId, actor, nowIso);

  if (!access.exists) {
    throw Object.assign(new Error("File or folder not found"), {
      status: 404,
      code: "NODE_NOT_FOUND",
    });
  }
  if (!access.tenantMatch) {
    throw Object.assign(new Error("Cross-tenant access denied"), {
      status: 403,
      code: "TENANT_ISOLATION_DENIED",
    });
  }
  if (!access.role || !canRolePerform(access.role, action)) {
    throw Object.assign(new Error(`Insufficient ACL role for action "${action}"`), {
      status: 403,
      code: "ACL_FORBIDDEN",
    });
  }

  return { actor, role: access.role, node: access.node, drive: access.drive };
}
