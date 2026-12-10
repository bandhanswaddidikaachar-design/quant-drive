/**
 * QuantDrive /mcp Scoped Tool Contract (ADR-025).
 *
 * Exposes read, write, and destructive tool descriptors with:
 *   - Explicit `accessLevel` ('read' | 'write' | 'destructive')
 *   - QuantID delegated scope checks (`drive.read`, `drive.write`, `drive.share`, `drive.delete`)
 *   - Mandatory ADR-025 Consent Sheet enforcement on all write & destructive actions
 *   - Strict tenant isolation & per-node ACL enforcement inside DriveService
 */

import { assertActor } from "./acl.mjs";

export const MCP_TOOLS = Object.freeze([
  {
    name: "drive.files.list",
    description: "List tenant-isolated files and folders accessible to the actor.",
    accessLevel: "read",
    requiredScope: "drive.read",
    requiresConsent: false,
    inputSchema: {
      type: "object",
      properties: {
        driveId: { type: "string" },
        parentId: { type: ["string", "null"] },
        q: { type: "string" },
        includeTrashed: { type: "boolean" },
      },
    },
  },
  {
    name: "drive.files.get",
    description: "Read file or folder metadata and current version info.",
    accessLevel: "read",
    requiredScope: "drive.read",
    requiresConsent: false,
    inputSchema: {
      type: "object",
      required: ["nodeId"],
      properties: {
        nodeId: { type: "string" },
      },
    },
  },
  {
    name: "drive.versions.list",
    description: "List immutable version history for a file node.",
    accessLevel: "read",
    requiredScope: "drive.read",
    requiresConsent: false,
    inputSchema: {
      type: "object",
      required: ["nodeId"],
      properties: {
        nodeId: { type: "string" },
      },
    },
  },
  {
    name: "drive.folder.create",
    description: "Create a folder inside a drive (requires drive.write scope + ADR-025 Consent Sheet).",
    accessLevel: "write",
    requiredScope: "drive.write",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["driveId", "name", "consent"],
      properties: {
        driveId: { type: "string" },
        parentId: { type: ["string", "null"] },
        name: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "drive.version.restore",
    description: "Restore a previous immutable file version as a new head version (requires drive.write + Consent Sheet).",
    accessLevel: "write",
    requiredScope: "drive.write",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["nodeId", "consent"],
      properties: {
        nodeId: { type: "string" },
        versionNum: { type: "integer" },
        versionId: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "drive.share.create",
    description: "Create an expiring share link for a file or folder (requires drive.share + Consent Sheet).",
    accessLevel: "write",
    requiredScope: "drive.share",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["nodeId", "consent"],
      properties: {
        nodeId: { type: "string" },
        role: { type: "string", enum: ["viewer", "editor"] },
        expiresInSeconds: { type: "integer" },
        allowDownload: { type: "boolean" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "drive.file.trash",
    description: "Move a file or folder to trash (requires drive.write + ADR-025 Consent Sheet).",
    accessLevel: "destructive",
    requiredScope: "drive.write",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["nodeId", "consent"],
      properties: {
        nodeId: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "drive.file.delete",
    description: "Permanently purge a file or folder and revoke active shares (requires drive.delete + ADR-025 Consent Sheet).",
    accessLevel: "destructive",
    requiredScope: "drive.delete",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["nodeId", "consent"],
      properties: {
        nodeId: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
  {
    name: "drive.share.revoke",
    description: "Revoke an active share link immediately (requires drive.share + ADR-025 Consent Sheet).",
    accessLevel: "destructive",
    requiredScope: "drive.share",
    requiresConsent: true,
    inputSchema: {
      type: "object",
      required: ["shareId", "consent"],
      properties: {
        shareId: { type: "string" },
        consent: { type: "object" },
      },
    },
  },
]);

function assertScope(actor, requiredScope) {
  if (!actor.scopes.includes(requiredScope)) {
    throw Object.assign(new Error(`Missing required QuantID delegated scope "${requiredScope}"`), {
      status: 403,
      code: "INSUFFICIENT_SCOPE",
      details: { requiredScope, grantedScopes: actor.scopes },
    });
  }
}

function assertConsentSheet(tool, args, actor) {
  const consent = args?.consent;
  const targetId = String(args?.nodeId || args?.shareId || args?.driveId || "");
  const valid =
    consent &&
    typeof consent === "object" &&
    consent.approved === true &&
    typeof consent.consentId === "string" &&
    consent.consentId.trim().length > 0 &&
    (!consent.scope || consent.scope === tool.requiredScope) &&
    (!consent.targetId || consent.targetId === targetId) &&
    (!consent.actorId || consent.actorId === actor.userId);

  if (!valid) {
    throw Object.assign(
      new Error(`ADR-025 Consent Sheet approval required before executing "${tool.name}"`),
      {
        status: 403,
        code: "CONSENT_REQUIRED",
        details: {
          consentSheet: {
            adr: "ADR-025",
            tool: tool.name,
            accessLevel: tool.accessLevel,
            requiredScope: tool.requiredScope,
            targetId: targetId || null,
            tenantId: actor.tenantId,
            actorId: actor.userId,
          },
        },
      },
    );
  }
  return consent.consentId.trim();
}

export function createMcpHandler(service) {
  return {
    listTools() {
      return {
        protocol: "quant-mcp/2026-01",
        adr: "ADR-025",
        tools: MCP_TOOLS,
      };
    },

    async invokeTool(rawActor, toolName, args = {}) {
      const actor = assertActor(rawActor);
      const tool = MCP_TOOLS.find((t) => t.name === toolName);
      if (!tool) {
        throw Object.assign(new Error(`Unknown MCP tool "${toolName}"`), {
          status: 404,
          code: "UNKNOWN_MCP_TOOL",
        });
      }

      assertScope(actor, tool.requiredScope);

      let consentId = null;
      if (tool.requiresConsent) {
        consentId = assertConsentSheet(tool, args, actor);
      }

      const auditMeta = { source: "mcp", tool: tool.name, consentId };

      switch (tool.name) {
        case "drive.files.list":
          return {
            tenantId: actor.tenantId,
            nodes: service.listNodes(actor, {
              driveId: args.driveId,
              parentId: args.parentId,
              q: args.q,
              includeTrashed: args.includeTrashed,
            }),
          };
        case "drive.files.get":
          return { node: service.getNode(actor, String(args.nodeId || "")) };
        case "drive.versions.list":
          return { versions: service.listVersions(actor, String(args.nodeId || "")) };
        case "drive.folder.create":
          return {
            folder: service.createFolder(
              actor,
              { driveId: args.driveId, parentId: args.parentId, name: args.name },
              auditMeta,
            ),
          };
        case "drive.version.restore":
          return service.restoreVersion(
            actor,
            String(args.nodeId || ""),
            { versionId: args.versionId, versionNum: args.versionNum },
            auditMeta,
          );
        case "drive.share.create":
          return service.createShareLink(
            actor,
            String(args.nodeId || ""),
            {
              role: args.role,
              expiresInSeconds: args.expiresInSeconds,
              allowDownload: args.allowDownload,
            },
            auditMeta,
          );
        case "drive.file.trash":
          return {
            node: service.trashNode(actor, String(args.nodeId || ""), auditMeta),
          };
        case "drive.file.delete":
          return service.deleteNode(actor, String(args.nodeId || ""), auditMeta);
        case "drive.share.revoke":
          return {
            share: service.revokeShareLink(actor, String(args.shareId || ""), auditMeta),
          };
        default:
          throw Object.assign(new Error(`Unhandled MCP tool "${tool.name}"`), { status: 500 });
      }
    },
  };
}
