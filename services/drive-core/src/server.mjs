/**
 * QuantDrive Core — Zero-Dependency Node 24 ESM HTTP Server (ADR-011, ADR-025, ADR-031).
 *
 * Routes:
 *   - GET /, GET /index.html, GET /styles.css, GET /app.mjs, GET /favicon.svg (QuantDrive Web UI)
 *   - GET /health, GET /healthz
 *   - GET /v1/drives, POST /v1/drives
 *   - GET /v1/files, POST /v1/files
 *   - GET /v1/files/:id, PATCH /v1/files/:id, DELETE /v1/files/:id
 *   - GET /v1/files/:id/content, PUT /v1/files/:id/content
 *   - GET /v1/files/:id/versions
 *   - POST /v1/files/:id/versions/:versionNum/restore
 *   - GET /v1/files/:id/acl, POST /v1/files/:id/acl, DELETE /v1/files/:id/acl/:principalType/:principalId
 *   - POST /v1/uploads, GET /v1/uploads/:id, DELETE /v1/uploads/:id
 *   - PUT /v1/uploads/:id/parts/:partNumber
 *   - POST /v1/uploads/:id/complete, POST /v1/uploads/:id/abort
 *   - POST /v1/shares, GET /v1/shares?nodeId=...
 *   - POST /v1/shares/:id/revoke
 *   - GET /v1/shares/resolve/:token
 *   - GET /mcp, GET /mcp/tools, POST /mcp
 */

import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { URL, fileURLToPath } from "node:url";

import { DriveService } from "./drive-service.mjs";
import { createMcpHandler } from "./mcp.mjs";
import { createObjectStore } from "./object-store.mjs";
import { createQuantIdAuth, isAuthError } from "./quantid-auth.mjs";
import { openDriveStore } from "./store.mjs";

const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_PART_BYTES = 32 * 1024 * 1024;
const DEFAULT_WEB_DIR = resolve(fileURLToPath(new URL("../../../apps/web", import.meta.url)));

const STATIC_MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
});

const WEB_CSP = [
  "default-src 'self'",
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self' https://cloudflareinsights.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

function applySecurityHeaders(res, { isStatic = false } = {}) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isStatic) {
    res.setHeader("Content-Security-Policy", WEB_CSP);
  }
}

function tryServeStatic(req, res, webDir, method) {
  if (method !== "GET" && method !== "HEAD") return false;
  const rawTarget = String(req.url || "/").split("?")[0];
  let decoded;
  try {
    decoded = decodeURIComponent(rawTarget);
  } catch {
    sendJson(res, 400, { error: "INVALID_PATH", code: "INVALID_PATH", message: "Malformed request path" });
    return true;
  }

  if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) {
    sendJson(res, 403, { error: "FORBIDDEN_PATH", code: "FORBIDDEN_PATH", message: "Path traversal denied" });
    return true;
  }

  if (
    decoded === "/health" ||
    decoded === "/healthz" ||
    decoded === "/mcp" ||
    decoded.startsWith("/mcp/") ||
    decoded.startsWith("/v1/")
  ) {
    return false;
  }

  const relPath = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const fullPath = resolve(webDir, relPath);
  const rootPrefix = webDir.endsWith(sep) ? webDir : `${webDir}${sep}`;
  if (fullPath !== webDir && !fullPath.startsWith(rootPrefix)) {
    sendJson(res, 403, { error: "FORBIDDEN_PATH", code: "FORBIDDEN_PATH", message: "Path outside web root" });
    return true;
  }

  const ext = extname(fullPath).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext];
  if (!contentType) return false;

  let stat;
  try {
    stat = statSync(fullPath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;

  const content = readFileSync(fullPath);
  applySecurityHeaders(res, { isStatic: true });
  res.writeHead(200, {
    "content-type": contentType,
    "content-length": content.length,
    "cache-control": ext === ".svg" ? "public, max-age=300" : "no-cache",
  });
  res.end(method === "HEAD" ? undefined : content);
  return true;
}

function sendJson(res, status, body) {
  applySecurityHeaders(res);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendBinary(res, status, buffer, contentType = "application/octet-stream", extraHeaders = {}) {
  applySecurityHeaders(res);
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": buffer.length,
    "cache-control": "no-store",
  });
  res.end(buffer);
}

function readRawBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectPromise(
          Object.assign(new Error("Request payload too large"), {
            status: 413,
            code: "PAYLOAD_TOO_LARGE",
          }),
        );
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", rejectPromise);
  });
}

async function readJson(req) {
  const buf = await readRawBody(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed;
  } catch {
    throw Object.assign(new Error("Malformed JSON body"), {
      status: 400,
      code: "INVALID_JSON",
    });
  }
}

function safeDecodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw Object.assign(new Error("Malformed path segment"), {
      status: 400,
      code: "INVALID_PATH",
    });
  }
}

export function createDriveServer(options = {}) {
  const dbPath =
    options.dbPath ??
    process.env.QUANT_DRIVE_DB_PATH ??
    resolve(process.cwd(), "data/quant-drive-core.sqlite");
  const db = openDriveStore(dbPath);
  const objectStore =
    options.objectStore ||
    createObjectStore({
      driver: options.storageDriver,
      blobRoot: options.blobRoot ?? resolve(process.cwd(), "data/blobs"),
    });
  const service = new DriveService(db, objectStore, { clock: options.clock });
  const mcp = createMcpHandler(service);
  const webDir = resolve(options.webDir ?? process.env.QUANT_DRIVE_WEB_DIR ?? DEFAULT_WEB_DIR);
  const auth =
    options.authenticator ??
    (typeof options.auth?.authenticate === "function"
      ? options.auth
      : createQuantIdAuth({ ...process.env, ...(options.env || {}) }, options.auth || {}));

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();

      if (tryServeStatic(req, res, webDir, method)) {
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
        const modeRow = db.prepare("PRAGMA journal_mode;").get();
        return sendJson(res, 200, {
          ok: true,
          service: "quant-drive/drive-core",
          sqlite_journal_mode: modeRow?.journal_mode || "unknown",
          storage_driver: objectStore.driver,
        });
      }

      // Public share link resolution (capability token; no tenant identity required)
      const shareResolveMatch = /^\/v1\/shares\/resolve\/([^/]+)$/.exec(pathname);
      if (shareResolveMatch && (method === "GET" || method === "POST")) {
        const token = safeDecodeSegment(shareResolveMatch[1]);
        const download = url.searchParams.get("download") === "1" || url.searchParams.get("download") === "true";
        let password = typeof req.headers["x-share-password"] === "string"
          ? req.headers["x-share-password"]
          : url.searchParams.get("password") || undefined;
        if (method === "POST") {
          const body = await readJson(req);
          if (body.password !== undefined) password = String(body.password);
        }
        const resolved = await service.resolveShareLink(token, { password, download });
        if (download && resolved.content) {
          return sendBinary(
            res,
            200,
            resolved.content,
            resolved.version?.mimeType || "application/octet-stream",
            {
              "X-Content-Sha256": resolved.version?.blobSha256 || "",
            },
          );
        }
        return sendJson(res, 200, {
          share: resolved.share,
          node: resolved.node,
          version: resolved.version,
        });
      }

      // Every remaining route requires a verified QuantID bearer JWT.
      // Raw x-quant-* identity headers are ignored and never trusted.
      let actor;
      try {
        actor = await auth.authenticate(req);
      } catch (err) {
        if (isAuthError(err)) {
          return sendJson(res, 401, { error: "unauthorized" });
        }
        throw err;
      }

      // MCP routes (ADR-025)
      if (method === "GET" && (pathname === "/mcp" || pathname === "/mcp/tools")) {
        return sendJson(res, 200, mcp.listTools());
      }

      if (method === "POST" && pathname === "/mcp") {
        const body = await readJson(req);
        if (body.jsonrpc === "2.0") {
          if (body.method === "tools/list") {
            return sendJson(res, 200, { jsonrpc: "2.0", id: body.id ?? null, result: mcp.listTools() });
          }
          if (body.method === "tools/call") {
            const name = body.params?.name;
            const args = body.params?.arguments || {};
            const result = await mcp.invokeTool(actor, name, args);
            return sendJson(res, 200, { jsonrpc: "2.0", id: body.id ?? null, result });
          }
          return sendJson(res, 400, {
            jsonrpc: "2.0",
            id: body.id ?? null,
            error: { code: -32601, message: `Unsupported JSON-RPC method "${body.method}"` },
          });
        }
        const toolName = body.tool || body.name;
        const result = await mcp.invokeTool(actor, toolName, body.arguments || body.args || {});
        return sendJson(res, 200, { ok: true, result });
      }

      // Drives
      if (pathname === "/v1/drives" && method === "GET") {
        return sendJson(res, 200, { drives: service.listDrives(actor) });
      }
      if (pathname === "/v1/drives" && method === "POST") {
        const body = await readJson(req);
        const drive = service.createDrive(actor, body);
        return sendJson(res, 201, { drive });
      }

      // Files & Folders collection
      if (pathname === "/v1/files" && method === "GET") {
        const parentParam = url.searchParams.has("parentId")
          ? url.searchParams.get("parentId")
          : undefined;
        const nodes = service.listNodes(actor, {
          driveId: url.searchParams.get("driveId") || undefined,
          parentId: parentParam,
          kind: url.searchParams.get("kind") || undefined,
          q: url.searchParams.get("q") || undefined,
          includeTrashed: url.searchParams.get("includeTrashed") === "true",
        });
        return sendJson(res, 200, { nodes });
      }
      if (pathname === "/v1/files" && method === "POST") {
        const body = await readJson(req);
        if (body.kind === "folder") {
          const folder = service.createFolder(actor, body);
          return sendJson(res, 201, { node: folder });
        }
        const uploaded = await service.uploadFile(actor, body);
        return sendJson(res, 201, uploaded);
      }

      // Single file/folder & sub-routes
      const fileMatch = /^\/v1\/files\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (fileMatch) {
        const nodeId = safeDecodeSegment(fileMatch[1]);
        const sub = fileMatch[2] || "";

        if (sub === "" && method === "GET") {
          return sendJson(res, 200, { node: service.getNode(actor, nodeId) });
        }
        if (sub === "" && method === "PATCH") {
          const body = await readJson(req);
          return sendJson(res, 200, { node: service.renameOrMoveNode(actor, nodeId, body) });
        }
        if (sub === "" && method === "DELETE") {
          const permanent = url.searchParams.get("permanent") === "true";
          if (permanent) {
            return sendJson(res, 200, service.deleteNode(actor, nodeId));
          }
          return sendJson(res, 200, { node: service.trashNode(actor, nodeId) });
        }
        if (sub === "content" && method === "GET") {
          const versionNum = url.searchParams.get("version") || undefined;
          const downloaded = await service.downloadFile(actor, nodeId, { versionNum });
          return sendBinary(
            res,
            200,
            downloaded.content,
            downloaded.version.mimeType,
            {
              "X-Content-Sha256": downloaded.version.blobSha256,
              "X-Version-Num": String(downloaded.version.versionNum),
            },
          );
        }
        if (sub === "content" && (method === "PUT" || method === "POST")) {
          const ct = String(req.headers["content-type"] || "");
          if (ct.includes("application/json")) {
            const body = await readJson(req);
            const result = await service.uploadFile(actor, { ...body, nodeId });
            return sendJson(res, 201, result);
          }
          const raw = await readRawBody(req, MAX_PART_BYTES);
          const expectedSha256 =
            typeof req.headers["x-content-sha256"] === "string"
              ? req.headers["x-content-sha256"]
              : undefined;
          const result = await service.uploadFile(actor, {
            nodeId,
            content: raw,
            mimeType: ct || "application/octet-stream",
            expectedSha256,
          });
          return sendJson(res, 201, result);
        }
        if (sub === "versions" && method === "GET") {
          return sendJson(res, 200, { versions: service.listVersions(actor, nodeId) });
        }
        const restoreMatch = /^versions\/(\d+)\/restore$/.exec(sub);
        if (restoreMatch && method === "POST") {
          const restored = service.restoreVersion(actor, nodeId, {
            versionNum: Number(restoreMatch[1]),
          });
          return sendJson(res, 200, restored);
        }
        if (sub === "acl" && method === "GET") {
          return sendJson(res, 200, { acl: service.listAcl(actor, nodeId) });
        }
        if (sub === "acl" && method === "POST") {
          const body = await readJson(req);
          return sendJson(res, 200, { acl: service.grantAcl(actor, nodeId, body) });
        }
        const aclDelMatch = /^acl\/([^/]+)\/([^/]+)$/.exec(sub);
        if (aclDelMatch && method === "DELETE") {
          const acl = service.revokeAcl(
            actor,
            nodeId,
            safeDecodeSegment(aclDelMatch[1]),
            safeDecodeSegment(aclDelMatch[2]),
          );
          return sendJson(res, 200, { acl });
        }
      }

      // Resumable Chunked Upload Sessions
      if (pathname === "/v1/uploads" && method === "POST") {
        const body = await readJson(req);
        const session = await service.initUpload(actor, body);
        return sendJson(res, 201, { upload: session });
      }
      const uploadMatch = /^\/v1\/uploads\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (uploadMatch) {
        const uploadId = safeDecodeSegment(uploadMatch[1]);
        const sub = uploadMatch[2] || "";

        if (sub === "" && method === "GET") {
          return sendJson(res, 200, { upload: service.getUploadSession(actor, uploadId) });
        }
        if ((sub === "" && method === "DELETE") || (sub === "abort" && method === "POST")) {
          const aborted = await service.abortUpload(actor, uploadId);
          return sendJson(res, 200, { upload: aborted });
        }
        const partMatch = /^parts\/(\d+)$/.exec(sub);
        if (partMatch && method === "PUT") {
          const partNumber = Number(partMatch[1]);
          const ct = String(req.headers["content-type"] || "");
          if (ct.includes("application/json")) {
            const body = await readJson(req);
            const result = await service.uploadPart(actor, uploadId, partNumber, {
              data: body.data,
              dataBase64: body.dataBase64,
              partSha256: body.partSha256 || body.sha256,
            });
            return sendJson(res, 200, result);
          }
          const raw = await readRawBody(req, MAX_PART_BYTES);
          const partSha256 =
            typeof req.headers["x-part-sha256"] === "string"
              ? req.headers["x-part-sha256"]
              : undefined;
          const result = await service.uploadPart(actor, uploadId, partNumber, {
            data: raw,
            partSha256,
          });
          return sendJson(res, 200, result);
        }
        if (sub === "complete" && method === "POST") {
          const body = await readJson(req);
          const completed = await service.completeUpload(actor, uploadId, body);
          return sendJson(res, 200, completed);
        }
      }

      // Share links
      if (pathname === "/v1/shares" && method === "POST") {
        const body = await readJson(req);
        const created = service.createShareLink(actor, String(body.nodeId || ""), body);
        return sendJson(res, 201, created);
      }
      if (pathname === "/v1/shares" && method === "GET") {
        const nodeId = url.searchParams.get("nodeId") || "";
        return sendJson(res, 200, { shares: service.listShareLinks(actor, nodeId) });
      }
      const shareRevokeMatch = /^\/v1\/shares\/([^/]+)\/revoke$/.exec(pathname);
      if (shareRevokeMatch && method === "POST") {
        const share = service.revokeShareLink(actor, safeDecodeSegment(shareRevokeMatch[1]));
        return sendJson(res, 200, { share });
      }

      return sendJson(res, 404, { error: "NOT_FOUND", code: "NOT_FOUND", path: pathname });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 500;
      const body = {
        error: err?.code || "INTERNAL_ERROR",
        code: err?.code || "INTERNAL_ERROR",
        message: err?.message || "Unexpected error",
      };
      if (err?.details) body.details = err.details;
      return sendJson(res, status, body);
    }
  });

  return {
    server,
    db,
    objectStore,
    service,
    mcp,
    close() {
      return new Promise((resolveClose) => {
        server.close(() => {
          try {
            db.close();
          } catch {
            // already closed
          }
          resolveClose();
        });
      });
    },
  };
}
