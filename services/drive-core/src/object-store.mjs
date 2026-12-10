/**
 * QuantDrive ObjectStoreAdapter Contract, Local Disk Content-Addressed Adapter,
 * and Cloudflare R2 / SeaweedFS S3v4 SigV4 Adapter (zero external dependencies).
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const DEFAULT_PRESIGN_MAX_TTL_SECONDS = 120;

export function sha256Hex(bufferOrString) {
  return createHash("sha256").update(bufferOrString).digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function hmacSha256Hex(key, data) {
  return createHmac("sha256", key).update(data).digest("hex");
}

function sanitizeSegment(seg, label) {
  if (typeof seg !== "string" || seg.trim().length === 0) {
    throw Object.assign(new Error(`Invalid ${label}`), { status: 400, code: "INVALID_OBJECT_KEY" });
  }
  const clean = seg.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (clean === "." || clean === ".." || clean.includes("..")) {
    throw Object.assign(new Error(`Unsafe ${label}`), { status: 400, code: "INVALID_OBJECT_KEY" });
  }
  return clean;
}

export function normalizeObjectKey(key) {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw Object.assign(new Error("Object key is required"), { status: 400, code: "INVALID_OBJECT_KEY" });
  }
  const parts = key.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((p) => p === "." || p === ".." || p.includes("\\"))) {
    throw Object.assign(new Error("Unsafe object key"), { status: 400, code: "INVALID_OBJECT_KEY" });
  }
  return parts.join("/");
}

export function buildContentAddressedKey(tenantId, digestHex) {
  const safeTenant = sanitizeSegment(tenantId, "tenantId");
  const lower = String(digestHex || "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(lower)) {
    throw Object.assign(new Error("Invalid SHA-256 digest"), { status: 400, code: "INVALID_SHA256" });
  }
  return `tenants/${safeTenant}/blobs/${lower.slice(0, 2)}/${lower}`;
}

export function buildStagingPartKey(tenantId, uploadId, partNumber) {
  const safeTenant = sanitizeSegment(tenantId, "tenantId");
  const safeUpload = sanitizeSegment(uploadId, "uploadId");
  const padded = String(partNumber).padStart(6, "0");
  return `tenants/${safeTenant}/staging/${safeUpload}/part-${padded}`;
}

/**
 * Abstract ObjectStoreAdapter contract.
 */
export class ObjectStoreAdapter {
  get driver() {
    throw new Error("ObjectStoreAdapter.driver must be implemented");
  }

  objectKeyForDigest(tenantId, sha256) {
    return buildContentAddressedKey(tenantId, sha256);
  }

  async putObject(_objectKey, _data, _options = {}) {
    throw new Error("putObject not implemented");
  }

  async getObject(_objectKey) {
    throw new Error("getObject not implemented");
  }

  async headObject(_objectKey) {
    throw new Error("headObject not implemented");
  }

  async deleteObject(_objectKey) {
    throw new Error("deleteObject not implemented");
  }

  async initMultipart(_params) {
    throw new Error("initMultipart not implemented");
  }

  async putPart(_params) {
    throw new Error("putPart not implemented");
  }

  async completeMultipart(_params) {
    throw new Error("completeMultipart not implemented");
  }

  async abortMultipart(_params) {
    throw new Error("abortMultipart not implemented");
  }

  createPresignedUrl(_params) {
    throw new Error("createPresignedUrl not implemented");
  }
}

/**
 * Content-addressed local filesystem adapter for dev and CI.
 */
export class LocalDiskObjectStore extends ObjectStoreAdapter {
  constructor(options = {}) {
    super();
    this.rootDir = resolve(options.rootDir || join(process.cwd(), "data", "blobs"));
  }

  get driver() {
    return "local";
  }

  #resolveSafePath(objectKey) {
    const normalized = normalizeObjectKey(objectKey);
    const full = resolve(this.rootDir, normalized);
    if (full !== this.rootDir && !full.startsWith(this.rootDir + sep)) {
      throw Object.assign(new Error("Object path escapes blob root"), {
        status: 400,
        code: "INVALID_OBJECT_KEY",
      });
    }
    return full;
  }

  async putObject(objectKey, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const digest = sha256Hex(buf);
    const targetPath = this.#resolveSafePath(objectKey);
    await mkdir(dirname(targetPath), { recursive: true });
    const tmpPath = `${targetPath}.tmp-${randomUUID()}`;
    await writeFile(tmpPath, buf);
    await rename(tmpPath, targetPath);
    return {
      objectKey: normalizeObjectKey(objectKey),
      sizeBytes: buf.length,
      sha256: digest,
      etag: `"${digest}"`,
    };
  }

  async getObject(objectKey) {
    const targetPath = this.#resolveSafePath(objectKey);
    try {
      const buf = await readFile(targetPath);
      return buf;
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw Object.assign(new Error(`Blob not found: ${objectKey}`), {
          status: 404,
          code: "BLOB_NOT_FOUND",
        });
      }
      throw err;
    }
  }

  async headObject(objectKey) {
    const targetPath = this.#resolveSafePath(objectKey);
    try {
      const st = await stat(targetPath);
      return { exists: true, sizeBytes: st.size, objectKey: normalizeObjectKey(objectKey) };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { exists: false, sizeBytes: 0, objectKey: normalizeObjectKey(objectKey) };
      }
      throw err;
    }
  }

  async deleteObject(objectKey) {
    const targetPath = this.#resolveSafePath(objectKey);
    await rm(targetPath, { force: true });
    return { deleted: true, objectKey: normalizeObjectKey(objectKey) };
  }

  async initMultipart({ tenantId, uploadId }) {
    const safeTenant = sanitizeSegment(tenantId, "tenantId");
    const safeUpload = sanitizeSegment(uploadId, "uploadId");
    const stagingPrefix = `tenants/${safeTenant}/staging/${safeUpload}`;
    await mkdir(this.#resolveSafePath(`${stagingPrefix}/.keep`).replace(/[/\\]\.keep$/, ""), {
      recursive: true,
    });
    return {
      storageUploadId: `local-mp-${safeUpload}`,
      stagingPrefix,
    };
  }

  async putPart({ tenantId, uploadId, partNumber, data }) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const partKey = buildStagingPartKey(tenantId, uploadId, partNumber);
    const result = await this.putObject(partKey, buf);
    return {
      partNumber,
      objectKey: result.objectKey,
      sizeBytes: result.sizeBytes,
      sha256: result.sha256,
      etag: result.etag,
    };
  }

  async completeMultipart({ tenantId, uploadId, parts, expectedSha256 }) {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const buffers = [];
    for (const part of sorted) {
      const partBuf = await this.getObject(part.objectKey);
      if (part.sha256 && sha256Hex(partBuf) !== part.sha256) {
        throw Object.assign(new Error(`Part ${part.partNumber} stored checksum mismatch`), {
          status: 400,
          code: "CHECKSUM_MISMATCH",
        });
      }
      buffers.push(partBuf);
    }

    const combined = Buffer.concat(buffers);
    const actualSha256 = sha256Hex(combined);
    if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
      throw Object.assign(
        new Error(`Final object SHA-256 mismatch (expected ${expectedSha256}, got ${actualSha256})`),
        {
          status: 400,
          code: "CHECKSUM_MISMATCH",
        },
      );
    }

    const objectKey = this.objectKeyForDigest(tenantId, actualSha256);
    const putRes = await this.putObject(objectKey, combined);

    const safeTenant = sanitizeSegment(tenantId, "tenantId");
    const safeUpload = sanitizeSegment(uploadId, "uploadId");
    const stagingDir = this.#resolveSafePath(`tenants/${safeTenant}/staging/${safeUpload}`);
    await rm(stagingDir, { recursive: true, force: true });

    return {
      objectKey: putRes.objectKey,
      sizeBytes: combined.length,
      sha256: actualSha256,
      etag: putRes.etag,
    };
  }

  async abortMultipart({ tenantId, uploadId }) {
    const safeTenant = sanitizeSegment(tenantId, "tenantId");
    const safeUpload = sanitizeSegment(uploadId, "uploadId");
    const stagingDir = this.#resolveSafePath(`tenants/${safeTenant}/staging/${safeUpload}`);
    await rm(stagingDir, { recursive: true, force: true });
    return { aborted: true };
  }

  createPresignedUrl({ method = "GET", objectKey, expiresInSeconds = 60 }) {
    const ttl = Math.min(Math.max(1, Number(expiresInSeconds) || 60), DEFAULT_PRESIGN_MAX_TTL_SECONDS);
    const normalized = normalizeObjectKey(objectKey);
    return {
      driver: this.driver,
      method: method.toUpperCase(),
      url: `file://${this.#resolveSafePath(normalized)}`,
      expiresInSeconds: ttl,
    };
  }
}

/**
 * AWS Signature Version 4 helpers for Cloudflare R2 & SeaweedFS S3 gateways.
 */
function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(pathStr) {
  return pathStr
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function formatAmzDates(nowDate = new Date()) {
  const iso = nowDate.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export function deriveSigV4SigningKey(secretAccessKey, dateStamp, region = "auto", service = "s3") {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

/**
 * Cloudflare R2 / SeaweedFS S3 SigV4-compatible ObjectStoreAdapter.
 *
 * Uses zero external dependencies (node:crypto + global fetch).
 * Supports both live R2/SeaweedFS endpoints and injectable fetch transport for contract tests.
 */
export class R2S3SigV4ObjectStore extends ObjectStoreAdapter {
  constructor(options = {}) {
    super();
    this.#driver = options.driver === "seaweedfs" ? "seaweedfs" : "r2";
    this.endpoint = String(options.endpoint || "https://r2.quantrinity.invalid").replace(/\/+$/, "");
    this.bucket = String(options.bucket || "quant-drive").trim();
    this.region = String(options.region || (this.#driver === "r2" ? "auto" : "us-east-1")).trim();
    this.accessKeyId = String(options.accessKeyId || "").trim();
    this.secretAccessKey = String(options.secretAccessKey || "").trim();
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.presignMaxTtlSeconds = Number(options.presignMaxTtlSeconds || DEFAULT_PRESIGN_MAX_TTL_SECONDS);
  }

  #driver;

  get driver() {
    return this.#driver;
  }

  #assertCredentials() {
    if (!this.accessKeyId || !this.secretAccessKey) {
      throw Object.assign(new Error(`Missing S3/R2 SigV4 credentials for driver "${this.#driver}"`), {
        status: 500,
        code: "OBJECT_STORE_MISCONFIGURED",
      });
    }
  }

  #buildPathAndHost(objectKey) {
    const base = new URL(this.endpoint);
    const normalizedKey = objectKey ? normalizeObjectKey(objectKey) : "";
    const basePrefix = base.pathname.replace(/\/+$/, "");
    const rawPath = normalizedKey
      ? `${basePrefix}/${this.bucket}/${normalizedKey}`
      : `${basePrefix}/${this.bucket}`;
    const canonicalUri = encodeS3Path(rawPath.startsWith("/") ? rawPath : `/${rawPath}`);
    return { base, host: base.host, canonicalUri };
  }

  signRequest({ method, objectKey = "", query = {}, headers = {}, body = undefined, now = new Date() }) {
    this.#assertCredentials();
    const upperMethod = method.toUpperCase();
    const { base, host, canonicalUri } = this.#buildPathAndHost(objectKey);
    const { amzDate, dateStamp } = formatAmzDates(now);

    const payloadBytes =
      body === undefined || body === null
        ? Buffer.alloc(0)
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(String(body));
    const payloadHash = sha256Hex(payloadBytes);

    const canonicalQueryEntries = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(String(v))])
      .sort(([aKey, aVal], [bKey, bVal]) => (aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey)));
    const canonicalQuery = canonicalQueryEntries.map(([k, v]) => `${k}=${v}`).join("&");

    const normalizedHeaders = new Map();
    normalizedHeaders.set("host", host);
    normalizedHeaders.set("x-amz-content-sha256", payloadHash);
    normalizedHeaders.set("x-amz-date", amzDate);
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined && v !== null) {
        normalizedHeaders.set(k.toLowerCase().trim(), String(v).trim().replace(/\s+/g, " "));
      }
    }

    const sortedHeaderNames = [...normalizedHeaders.keys()].sort();
    const canonicalHeaders = sortedHeaderNames.map((k) => `${k}:${normalizedHeaders.get(k)}\n`).join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const canonicalRequest = [
      upperMethod,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = deriveSigV4SigningKey(this.secretAccessKey, dateStamp, this.region, "s3");
    const signature = hmacSha256Hex(signingKey, stringToSign);

    const outHeaders = {};
    for (const [k, v] of normalizedHeaders.entries()) {
      if (k !== "host") outHeaders[k] = v;
    }
    outHeaders.authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const fullUrl = `${base.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
    return {
      method: upperMethod,
      url: fullUrl,
      headers: outHeaders,
      payloadHash,
      signature,
      scope,
      amzDate,
      canonicalRequest,
    };
  }

  createPresignedUrl({ method = "GET", objectKey, expiresInSeconds = 60, now = new Date() }) {
    this.#assertCredentials();
    const ttl = Math.min(
      Math.max(1, Number(expiresInSeconds) || 60),
      this.presignMaxTtlSeconds,
    );
    const upperMethod = method.toUpperCase();
    const { base, host, canonicalUri } = this.#buildPathAndHost(objectKey);
    const { amzDate, dateStamp } = formatAmzDates(now);
    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const queryParams = {
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.accessKeyId}/${scope}`,
      "X-Amz-Date": amzDate,
      "X-Amz-Expires": String(ttl),
      "X-Amz-SignedHeaders": "host",
    };

    const canonicalQuery = Object.entries(queryParams)
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");

    const canonicalRequest = [
      upperMethod,
      canonicalUri,
      canonicalQuery,
      `host:${host}\n`,
      "host",
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = deriveSigV4SigningKey(this.secretAccessKey, dateStamp, this.region, "s3");
    const signature = hmacSha256Hex(signingKey, stringToSign);

    return {
      driver: this.#driver,
      method: upperMethod,
      url: `${base.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      expiresInSeconds: ttl,
      signature,
      scope,
    };
  }

  async #send(signed, body = undefined) {
    const res = await this.fetchImpl(signed.url, {
      method: signed.method,
      headers: signed.headers,
      body,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw Object.assign(
        new Error(`S3/R2 ${signed.method} failed (${res.status}): ${errText || res.statusText}`),
        {
          status: res.status === 404 ? 404 : 502,
          code: res.status === 404 ? "BLOB_NOT_FOUND" : "OBJECT_STORE_ERROR",
        },
      );
    }
    return res;
  }

  async putObject(objectKey, data, options = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const digest = sha256Hex(buf);
    const signed = this.signRequest({
      method: "PUT",
      objectKey,
      headers: {
        "content-type": options.contentType || "application/octet-stream",
        "content-length": String(buf.length),
      },
      body: buf,
    });
    const res = await this.#send(signed, buf);
    const etag = res.headers.get("etag") || `"${digest}"`;
    return {
      objectKey: normalizeObjectKey(objectKey),
      sizeBytes: buf.length,
      sha256: digest,
      etag,
    };
  }

  async getObject(objectKey) {
    const signed = this.signRequest({ method: "GET", objectKey });
    const res = await this.#send(signed);
    const ab = await res.arrayBuffer();
    return Buffer.from(ab);
  }

  async headObject(objectKey) {
    const signed = this.signRequest({ method: "HEAD", objectKey });
    const res = await this.fetchImpl(signed.url, { method: "HEAD", headers: signed.headers });
    if (res.status === 404) {
      return { exists: false, sizeBytes: 0, objectKey: normalizeObjectKey(objectKey) };
    }
    if (!res.ok) {
      throw Object.assign(new Error(`S3/R2 HEAD failed (${res.status})`), {
        status: 502,
        code: "OBJECT_STORE_ERROR",
      });
    }
    const len = Number(res.headers.get("content-length") || "0");
    return { exists: true, sizeBytes: len, objectKey: normalizeObjectKey(objectKey) };
  }

  async deleteObject(objectKey) {
    const signed = this.signRequest({ method: "DELETE", objectKey });
    await this.#send(signed);
    return { deleted: true, objectKey: normalizeObjectKey(objectKey) };
  }

  async initMultipart({ objectKey, tenantId, uploadId, contentType = "application/octet-stream" }) {
    const targetKey = objectKey || `tenants/${sanitizeSegment(tenantId, "tenantId")}/staging/${sanitizeSegment(uploadId, "uploadId")}/object`;
    const signed = this.signRequest({
      method: "POST",
      objectKey: targetKey,
      query: { uploads: "" },
      headers: { "content-type": contentType },
    });
    const res = await this.#send(signed);
    const xml = await res.text();
    const match = /<UploadId>([^<]+)<\/UploadId>/i.exec(xml);
    const storageUploadId = match ? match[1] : `s3-mp-${uploadId}`;
    return { storageUploadId, stagingPrefix: targetKey };
  }

  async putPart({ objectKey, tenantId, uploadId, storageUploadId, partNumber, data }) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const targetKey = objectKey || `tenants/${sanitizeSegment(tenantId, "tenantId")}/staging/${sanitizeSegment(uploadId, "uploadId")}/object`;
    const signed = this.signRequest({
      method: "PUT",
      objectKey: targetKey,
      query: { partNumber: String(partNumber), uploadId: storageUploadId },
      headers: { "content-length": String(buf.length) },
      body: buf,
    });
    const res = await this.#send(signed, buf);
    const digest = sha256Hex(buf);
    const etag = res.headers.get("etag") || `"${digest}"`;
    return {
      partNumber,
      objectKey: targetKey,
      sizeBytes: buf.length,
      sha256: digest,
      etag,
    };
  }

  async completeMultipart({ tenantId, uploadId, storageUploadId, objectKey, parts, expectedSha256 }) {
    const targetKey = objectKey || `tenants/${sanitizeSegment(tenantId, "tenantId")}/staging/${sanitizeSegment(uploadId, "uploadId")}/object`;
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const xmlParts = sorted
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag}</ETag></Part>`)
      .join("");
    const body = `<CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`;
    const signed = this.signRequest({
      method: "POST",
      objectKey: targetKey,
      query: { uploadId: storageUploadId },
      headers: { "content-type": "application/xml" },
      body,
    });
    const res = await this.#send(signed, body);
    const resXml = await res.text();
    const etagMatch = /<ETag>([^<]+)<\/ETag>/i.exec(resXml);
    const totalSize = sorted.reduce((acc, p) => acc + p.sizeBytes, 0);
    return {
      objectKey: normalizeObjectKey(targetKey),
      sizeBytes: totalSize,
      sha256: expectedSha256 || sha256Hex(sorted.map((p) => p.sha256).join(":")),
      etag: etagMatch ? etagMatch[1] : `"mp-${sorted.length}"`,
    };
  }

  async abortMultipart({ tenantId, uploadId, storageUploadId, objectKey }) {
    const targetKey = objectKey || `tenants/${sanitizeSegment(tenantId, "tenantId")}/staging/${sanitizeSegment(uploadId, "uploadId")}/object`;
    const signed = this.signRequest({
      method: "DELETE",
      objectKey: targetKey,
      query: { uploadId: storageUploadId },
    });
    await this.#send(signed);
    return { aborted: true };
  }
}

export function createObjectStore(options = {}) {
  const driver = String(options.driver || process.env.QUANT_DRIVE_STORAGE_DRIVER || "local").toLowerCase();
  if (driver === "r2" || driver === "seaweedfs") {
    return new R2S3SigV4ObjectStore({
      driver,
      endpoint: options.endpoint ?? process.env.QUANT_DRIVE_S3_ENDPOINT,
      bucket: options.bucket ?? process.env.QUANT_DRIVE_S3_BUCKET,
      region: options.region ?? process.env.QUANT_DRIVE_S3_REGION,
      accessKeyId: options.accessKeyId ?? process.env.QUANT_DRIVE_S3_ACCESS_KEY_ID,
      secretAccessKey: options.secretAccessKey ?? process.env.QUANT_DRIVE_S3_SECRET_ACCESS_KEY,
      fetchImpl: options.fetchImpl,
    });
  }
  if (driver === "local") {
    return new LocalDiskObjectStore({
      rootDir: options.blobRoot ?? process.env.QUANT_DRIVE_BLOB_ROOT,
    });
  }
  throw Object.assign(new Error(`Unsupported QUANT_DRIVE_STORAGE_DRIVER: "${driver}"`), {
    status: 500,
    code: "OBJECT_STORE_MISCONFIGURED",
  });
}
