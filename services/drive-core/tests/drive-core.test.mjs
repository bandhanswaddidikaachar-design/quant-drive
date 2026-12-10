import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  R2S3SigV4ObjectStore,
  createObjectStore,
  sha256Hex,
} from "../src/object-store.mjs";
import { createDriveServer } from "../src/server.mjs";

async function startTestApp(options = {}) {
  const app = createDriveServer(options);
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { app, baseUrl };
}

function actorHeaders(actor) {
  const headers = {};
  if (actor?.tenantId) headers["x-quant-tenant"] = actor.tenantId;
  if (actor?.userId) headers["x-quant-user"] = actor.userId;
  if (actor?.groups?.length) headers["x-quant-groups"] = actor.groups.join(",");
  if (actor?.scopes?.length) headers["x-quant-scopes"] = actor.scopes.join(" ");
  return headers;
}

async function apiJson(baseUrl, path, { method = "GET", actor = null, body = undefined, headers = {} } = {}) {
  const reqHeaders = {
    ...actorHeaders(actor),
    ...headers,
  };
  let payload;
  if (body !== undefined) {
    reqHeaders["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });
  const json = await res.json();
  return { status: res.status, json, headers: res.headers };
}

const ALICE = {
  tenantId: "tenant-alpha",
  userId: "alice",
  groups: ["eng"],
  scopes: ["drive.read", "drive.write", "drive.share", "drive.delete"],
};

const BOB = {
  tenantId: "tenant-alpha",
  userId: "bob",
  groups: ["design"],
  scopes: ["drive.read", "drive.write"],
};

const EVE_OTHER_TENANT = {
  tenantId: "tenant-beta",
  userId: "eve",
  groups: ["eng"],
  scopes: ["drive.read", "drive.write", "drive.share", "drive.delete"],
};

test("1. SQLite WAL persistence survives full server restart & preserves blobs", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-wal-"));
  const dbPath = join(workDir, "drive.sqlite");
  const blobRoot = join(workDir, "blobs");

  try {
    const first = await startTestApp({ dbPath, blobRoot });
    const health = await apiJson(first.baseUrl, "/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.sqlite_journal_mode, "wal");
    assert.equal(health.json.storage_driver, "local");

    const drvRes = await apiJson(first.baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "Alice Drive", kind: "personal" },
    });
    assert.equal(drvRes.status, 201);
    const driveId = drvRes.json.drive.id;

    const folderRes = await apiJson(first.baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: { kind: "folder", driveId, name: "Specs" },
    });
    assert.equal(folderRes.status, 201);
    const folderId = folderRes.json.node.id;

    const payloadBytes = Buffer.from("durable-wal-payload-v1", "utf8");
    const expectedHash = sha256Hex(payloadBytes);
    const fileRes = await apiJson(first.baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId,
        parentId: folderId,
        name: "architecture.txt",
        mimeType: "text/plain",
        contentBase64: payloadBytes.toString("base64"),
        expectedSha256: expectedHash,
      },
    });
    assert.equal(fileRes.status, 201);
    const fileId = fileRes.json.node.id;

    // Close first instance completely.
    await first.app.close();

    // Restart fresh instance pointing to same SQLite WAL DB and blob root.
    const second = await startTestApp({ dbPath, blobRoot });
    try {
      const nodeGet = await apiJson(second.baseUrl, `/v1/files/${fileId}`, { actor: ALICE });
      assert.equal(nodeGet.status, 200);
      assert.equal(nodeGet.json.node.name, "architecture.txt");
      assert.equal(nodeGet.json.node.currentVersionNum, 1);
      assert.equal(nodeGet.json.node.currentVersion.blobSha256, expectedHash);

      const dlRes = await fetch(`${second.baseUrl}/v1/files/${fileId}/content`, {
        headers: actorHeaders(ALICE),
      });
      assert.equal(dlRes.status, 200);
      const downloaded = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(downloaded.toString("utf8"), "durable-wal-payload-v1");
      assert.equal(dlRes.headers.get("x-content-sha256"), expectedHash);
    } finally {
      await second.app.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("2. Immutable multi-version upload & non-destructive version rollback", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-ver-"));
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
  });

  try {
    const drv = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "Engineering", kind: "personal" },
    });
    const driveId = drv.json.drive.id;

    const v1Text = "version-one-content";
    const v2Text = "version-two-content-updated";
    const v3Text = "version-three-content-final";

    const f1 = await apiJson(baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId,
        name: "roadmap.md",
        mimeType: "text/markdown",
        contentBase64: Buffer.from(v1Text).toString("base64"),
      },
    });
    assert.equal(f1.status, 201);
    const nodeId = f1.json.node.id;
    const v1Id = f1.json.version.id;

    const f2 = await apiJson(baseUrl, `/v1/files/${nodeId}/content`, {
      method: "PUT",
      actor: ALICE,
      body: {
        mimeType: "text/markdown",
        contentBase64: Buffer.from(v2Text).toString("base64"),
      },
    });
    assert.equal(f2.status, 201);
    assert.equal(f2.json.version.versionNum, 2);

    const f3 = await apiJson(baseUrl, `/v1/files/${nodeId}/content`, {
      method: "PUT",
      actor: ALICE,
      body: {
        mimeType: "text/markdown",
        contentBase64: Buffer.from(v3Text).toString("base64"),
      },
    });
    assert.equal(f3.status, 201);
    assert.equal(f3.json.version.versionNum, 3);

    // Direct SQL mutation on file_versions must fail (immutability trigger).
    assert.throws(() => {
      app.db.prepare("UPDATE file_versions SET blob_sha256 = 'tampered' WHERE id = ?").run(v1Id);
    }, /immutable/);
    assert.throws(() => {
      app.db.prepare("DELETE FROM file_versions WHERE id = ?").run(v1Id);
    }, /immutable/);

    // Restore version 1 -> creates immutable version 4 pointing to v1 blob.
    const restoreRes = await apiJson(baseUrl, `/v1/files/${nodeId}/versions/1/restore`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json.version.versionNum, 4);
    assert.equal(restoreRes.json.version.restoredFromVersionId, v1Id);
    assert.equal(restoreRes.json.version.blobSha256, sha256Hex(v1Text));

    const dlHead = await fetch(`${baseUrl}/v1/files/${nodeId}/content`, {
      headers: actorHeaders(ALICE),
    });
    assert.equal(await dlHead.text(), v1Text);

    const dlV2 = await fetch(`${baseUrl}/v1/files/${nodeId}/content?version=2`, {
      headers: actorHeaders(ALICE),
    });
    assert.equal(await dlV2.text(), v2Text);

    const versionsList = await apiJson(baseUrl, `/v1/files/${nodeId}/versions`, { actor: ALICE });
    assert.equal(versionsList.status, 200);
    assert.equal(versionsList.json.versions.length, 4);
    assert.deepEqual(
      versionsList.json.versions.map((v) => v.versionNum),
      [4, 3, 2, 1],
    );
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("3. Fail-closed tenant isolation, inherited ACL enforcement & expired ACL denial", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-acl-"));
  let currentNow = "2026-12-10T10:00:00.000Z";
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
    clock: () => currentNow,
  });

  try {
    const drv = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "Vault", kind: "personal" },
    });
    const driveId = drv.json.drive.id;

    const folder = await apiJson(baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: { kind: "folder", driveId, name: "Confidential" },
    });
    const folderId = folder.json.node.id;

    const file = await apiJson(baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId,
        parentId: folderId,
        name: "q4-budget.csv",
        contentBase64: Buffer.from("rev,1000\n").toString("base64"),
      },
    });
    const fileId = file.json.node.id;

    // Missing identity -> 401 fail-closed.
    const unauth = await apiJson(baseUrl, `/v1/files/${fileId}`);
    assert.equal(unauth.status, 401);

    // Cross-tenant access -> 403 TENANT_ISOLATION_DENIED & empty list.
    const eveRead = await apiJson(baseUrl, `/v1/files/${fileId}`, { actor: EVE_OTHER_TENANT });
    assert.equal(eveRead.status, 403);
    assert.equal(eveRead.json.code, "TENANT_ISOLATION_DENIED");

    const eveList = await apiJson(baseUrl, "/v1/files", { actor: EVE_OTHER_TENANT });
    assert.equal(eveList.status, 200);
    assert.equal(eveList.json.nodes.length, 0);

    // Same-tenant Bob without ACL -> 403 ACL_FORBIDDEN.
    const bobDenied = await apiJson(baseUrl, `/v1/files/${fileId}`, { actor: BOB });
    assert.equal(bobDenied.status, 403);
    assert.equal(bobDenied.json.code, "ACL_FORBIDDEN");

    // Grant viewer ACL on parent folder -> Bob inherits viewer on child file.
    const grantViewer = await apiJson(baseUrl, `/v1/files/${folderId}/acl`, {
      method: "POST",
      actor: ALICE,
      body: { principalType: "user", principalId: "bob", role: "viewer" },
    });
    assert.equal(grantViewer.status, 200);

    const bobRead = await apiJson(baseUrl, `/v1/files/${fileId}`, { actor: BOB });
    assert.equal(bobRead.status, 200);
    assert.equal(bobRead.json.node.effectiveRole, "viewer");

    // Viewer cannot write or manage ACLs.
    const bobWriteDenied = await apiJson(baseUrl, `/v1/files/${fileId}/content`, {
      method: "PUT",
      actor: BOB,
      body: { contentBase64: Buffer.from("hacked").toString("base64") },
    });
    assert.equal(bobWriteDenied.status, 403);
    assert.equal(bobWriteDenied.json.code, "ACL_FORBIDDEN");

    const bobAclDenied = await apiJson(baseUrl, `/v1/files/${fileId}/acl`, {
      method: "POST",
      actor: BOB,
      body: { principalType: "user", principalId: "bob", role: "owner" },
    });
    assert.equal(bobAclDenied.status, 403);

    // Grant temporary editor ACL on file to Bob, verify write works, then expire clock.
    const grantEditor = await apiJson(baseUrl, `/v1/files/${fileId}/acl`, {
      method: "POST",
      actor: ALICE,
      body: {
        principalType: "user",
        principalId: "bob",
        role: "editor",
        expiresAt: "2026-12-10T10:05:00.000Z",
      },
    });
    assert.equal(grantEditor.status, 200);

    const bobWriteOk = await apiJson(baseUrl, `/v1/files/${fileId}/content`, {
      method: "PUT",
      actor: BOB,
      body: { contentBase64: Buffer.from("rev,2000\n").toString("base64") },
    });
    assert.equal(bobWriteOk.status, 201);
    assert.equal(bobWriteOk.json.version.versionNum, 2);

    // Editor still cannot permanently delete (requires owner).
    const bobDeleteDenied = await apiJson(baseUrl, `/v1/files/${fileId}?permanent=true`, {
      method: "DELETE",
      actor: BOB,
    });
    assert.equal(bobDeleteDenied.status, 403);

    // Advance time past editor grant expiry -> Bob falls back to inherited folder viewer -> write fails closed.
    currentNow = "2026-12-10T10:06:00.000Z";
    const bobExpiredWrite = await apiJson(baseUrl, `/v1/files/${fileId}/content`, {
      method: "PUT",
      actor: BOB,
      body: { contentBase64: Buffer.from("rev,3000\n").toString("base64") },
    });
    assert.equal(bobExpiredWrite.status, 403);
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("4. Resumable chunked upload (init -> part -> complete / abort) with SHA-256 verification", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-upload-"));
  const blobRoot = join(workDir, "blobs");
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot,
  });

  try {
    const drv = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "Media", kind: "personal" },
    });
    const driveId = drv.json.drive.id;

    const part1 = Buffer.from("CHUNK_ONE_000001|");
    const part2 = Buffer.from("CHUNK_TWO_000002|");
    const part3 = Buffer.from("CHUNK_THREE_000003");
    const fullBuffer = Buffer.concat([part1, part2, part3]);
    const fullSha = sha256Hex(fullBuffer);

    // Init upload
    const initRes = await apiJson(baseUrl, "/v1/uploads", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId,
        fileName: "bundle.bin",
        mimeType: "application/octet-stream",
        expectedSizeBytes: fullBuffer.length,
        expectedSha256: fullSha,
        chunkSizeBytes: 17,
      },
    });
    assert.equal(initRes.status, 201);
    const uploadId = initRes.json.upload.id;
    assert.equal(initRes.json.upload.status, "initiated");

    // Cross-tenant upload part must fail closed.
    const evePart = await fetch(`${baseUrl}/v1/uploads/${uploadId}/parts/1`, {
      method: "PUT",
      headers: { ...actorHeaders(EVE_OTHER_TENANT), "content-type": "application/octet-stream" },
      body: part1,
    });
    assert.equal(evePart.status, 403);

    // Bad part checksum must fail closed.
    const badPart = await fetch(`${baseUrl}/v1/uploads/${uploadId}/parts/1`, {
      method: "PUT",
      headers: {
        ...actorHeaders(ALICE),
        "content-type": "application/octet-stream",
        "x-part-sha256": "0".repeat(64),
      },
      body: part1,
    });
    assert.equal(badPart.status, 400);
    assert.equal((await badPart.json()).code, "CHECKSUM_MISMATCH");

    // Upload parts 1, 2, 3 with valid SHA-256 headers.
    for (const [idx, buf] of [
      [1, part1],
      [2, part2],
      [3, part3],
    ]) {
      const putRes = await fetch(`${baseUrl}/v1/uploads/${uploadId}/parts/${idx}`, {
        method: "PUT",
        headers: {
          ...actorHeaders(ALICE),
          "content-type": "application/octet-stream",
          "x-part-sha256": sha256Hex(buf),
        },
        body: buf,
      });
      assert.equal(putRes.status, 200);
    }

    // Wrong final expectedSha256 override must fail closed without creating a file.
    const badComplete = await apiJson(baseUrl, `/v1/uploads/${uploadId}/complete`, {
      method: "POST",
      actor: ALICE,
      body: { expectedSha256: "f".repeat(64) },
    });
    assert.equal(badComplete.status, 400);
    assert.equal(badComplete.json.code, "CHECKSUM_MISMATCH");

    // Complete with expected SHA-256.
    const okComplete = await apiJson(baseUrl, `/v1/uploads/${uploadId}/complete`, {
      method: "POST",
      actor: ALICE,
      body: {},
    });
    assert.equal(okComplete.status, 200);
    assert.equal(okComplete.json.session.status, "completed");
    assert.equal(okComplete.json.version.blobSha256, fullSha);
    assert.equal(okComplete.json.version.sizeBytes, fullBuffer.length);

    const fileId = okComplete.json.node.id;
    const dlRes = await fetch(`${baseUrl}/v1/files/${fileId}/content`, {
      headers: actorHeaders(ALICE),
    });
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), fullBuffer);

    // Abort flow cleans up staging and blocks further parts/complete.
    const initAbort = await apiJson(baseUrl, "/v1/uploads", {
      method: "POST",
      actor: ALICE,
      body: { driveId, fileName: "cancelled.bin" },
    });
    const abortId = initAbort.json.upload.id;
    await fetch(`${baseUrl}/v1/uploads/${abortId}/parts/1`, {
      method: "PUT",
      headers: { ...actorHeaders(ALICE), "content-type": "application/octet-stream" },
      body: Buffer.from("partial"),
    });

    const abortRes = await apiJson(baseUrl, `/v1/uploads/${abortId}/abort`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(abortRes.status, 200);
    assert.equal(abortRes.json.upload.status, "aborted");
    assert.equal(
      existsSync(join(blobRoot, "tenants", "tenant-alpha", "staging", abortId)),
      false,
    );

    const afterAbortComplete = await apiJson(baseUrl, `/v1/uploads/${abortId}/complete`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(afterAbortComplete.status, 409);
    assert.equal(afterAbortComplete.json.code, "UPLOAD_ABORTED");
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("5. Expiring & revocable share links enforce password, download toggle, expiry & revocation", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-share-"));
  let currentNow = "2026-12-10T12:00:00.000Z";
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
    clock: () => currentNow,
  });

  try {
    const drv = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "Shared", kind: "personal" },
    });
    const fileRes = await apiJson(baseUrl, "/v1/files", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId: drv.json.drive.id,
        name: "contract.pdf",
        mimeType: "application/pdf",
        contentBase64: Buffer.from("%PDF-1.7 test-contract").toString("base64"),
      },
    });
    const nodeId = fileRes.json.node.id;

    // Create password-protected expiring share link
    const shareRes = await apiJson(baseUrl, "/v1/shares", {
      method: "POST",
      actor: ALICE,
      body: {
        nodeId,
        role: "viewer",
        expiresInSeconds: 300,
        allowDownload: true,
        password: "correct-horse-battery",
      },
    });
    assert.equal(shareRes.status, 201);
    const { share, token } = shareRes.json;
    assert.ok(token.startsWith("qdrv_"));

    // Missing password -> 401
    const noPass = await apiJson(baseUrl, `/v1/shares/resolve/${token}`);
    assert.equal(noPass.status, 401);
    assert.equal(noPass.json.code, "SHARE_PASSWORD_REQUIRED");

    // Wrong password -> 403
    const badPass = await apiJson(baseUrl, `/v1/shares/resolve/${token}`, {
      method: "POST",
      body: { password: "wrong" },
    });
    assert.equal(badPass.status, 403);
    assert.equal(badPass.json.code, "INVALID_SHARE_PASSWORD");

    // Correct password -> 200 metadata & download
    const okMeta = await apiJson(baseUrl, `/v1/shares/resolve/${token}`, {
      headers: { "x-share-password": "correct-horse-battery" },
    });
    assert.equal(okMeta.status, 200);
    assert.equal(okMeta.json.node.name, "contract.pdf");

    const okDl = await fetch(`${baseUrl}/v1/shares/resolve/${token}?download=1`, {
      headers: { "x-share-password": "correct-horse-battery" },
    });
    assert.equal(okDl.status, 200);
    assert.equal(await okDl.text(), "%PDF-1.7 test-contract");

    // Cross-tenant revocation attempt fails closed.
    const eveRevoke = await apiJson(baseUrl, `/v1/shares/${share.id}/revoke`, {
      method: "POST",
      actor: EVE_OTHER_TENANT,
    });
    assert.equal(eveRevoke.status, 403);

    // Owner revokes share link -> resolve fails closed with 410 SHARE_REVOKED.
    const revokeOk = await apiJson(baseUrl, `/v1/shares/${share.id}/revoke`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(revokeOk.status, 200);
    assert.ok(revokeOk.json.share.revokedAt);

    const afterRevoke = await apiJson(baseUrl, `/v1/shares/resolve/${token}`, {
      headers: { "x-share-password": "correct-horse-battery" },
    });
    assert.equal(afterRevoke.status, 410);
    assert.equal(afterRevoke.json.code, "SHARE_REVOKED");

    // Create view-only expiring link & test expiry + allowDownload=false.
    const viewOnly = await apiJson(baseUrl, "/v1/shares", {
      method: "POST",
      actor: ALICE,
      body: { nodeId, expiresInSeconds: 60, allowDownload: false },
    });
    const viewToken = viewOnly.json.token;

    const dlBlocked = await apiJson(baseUrl, `/v1/shares/resolve/${viewToken}?download=1`);
    assert.equal(dlBlocked.status, 403);
    assert.equal(dlBlocked.json.code, "DOWNLOAD_DISABLED");

    currentNow = "2026-12-10T12:02:00.000Z";
    const expired = await apiJson(baseUrl, `/v1/shares/resolve/${viewToken}`);
    assert.equal(expired.status, 410);
    assert.equal(expired.json.code, "SHARE_EXPIRED");
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("6. Cloudflare R2 & SeaweedFS S3v4 ObjectStoreAdapter signing & multipart contract", async () => {
  const calls = [];
  const stored = new Map();

  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const parsed = new URL(url);
    const key = parsed.pathname;
    if (init.method === "PUT" && parsed.searchParams.has("partNumber")) {
      const partKey = `${key}#${parsed.searchParams.get("partNumber")}`;
      const buf = Buffer.from(init.body);
      stored.set(partKey, buf);
      return new Response("", { status: 200, headers: { etag: `"${sha256Hex(buf)}"` } });
    }
    if (init.method === "PUT") {
      const buf = Buffer.from(init.body);
      stored.set(key, buf);
      return new Response("", { status: 200, headers: { etag: `"${sha256Hex(buf)}"` } });
    }
    if (init.method === "GET") {
      const buf = stored.get(key);
      if (!buf) return new Response("Not Found", { status: 404 });
      return new Response(buf, { status: 200 });
    }
    if (init.method === "POST" && parsed.searchParams.has("uploads")) {
      return new Response("<InitiateMultipartUploadResult><UploadId>r2-mp-123</UploadId></InitiateMultipartUploadResult>", {
        status: 200,
      });
    }
    if (init.method === "POST" && parsed.searchParams.has("uploadId")) {
      return new Response('<CompleteMultipartUploadResult><ETag>"final-etag"</ETag></CompleteMultipartUploadResult>', {
        status: 200,
      });
    }
    if (init.method === "DELETE") {
      return new Response("", { status: 204 });
    }
    return new Response("Unsupported", { status: 400 });
  };

  const r2 = createObjectStore({
    driver: "r2",
    endpoint: "https://account123.r2.cloudflarestorage.com",
    bucket: "quant-drive-prod",
    region: "auto",
    accessKeyId: "AKIA_R2_TEST",
    secretAccessKey: "SECRET_R2_TEST",
    fetchImpl: mockFetch,
  });
  assert.ok(r2 instanceof R2S3SigV4ObjectStore);
  assert.equal(r2.driver, "r2");

  const fixedDate = new Date("2026-12-10T12:34:56.000Z");
  const key = r2.objectKeyForDigest("tenant-alpha", sha256Hex("hello-r2"));
  const signed = r2.signRequest({
    method: "PUT",
    objectKey: key,
    body: Buffer.from("hello-r2"),
    now: fixedDate,
  });
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIA_R2_TEST\/20261210\/auto\/s3\/aws4_request, SignedHeaders=.*, Signature=[a-f0-9]{64}$/,
  );
  assert.equal(signed.headers["x-amz-date"], "20261210T123456Z");
  assert.equal(signed.headers["x-amz-content-sha256"], sha256Hex("hello-r2"));

  // Presigned URL TTL capped at <= 120s per DESIGN_WORKPLACE_SUITE.md
  const presigned = r2.createPresignedUrl({
    method: "GET",
    objectKey: key,
    expiresInSeconds: 999,
    now: fixedDate,
  });
  assert.equal(presigned.expiresInSeconds, 120);
  const presignUrl = new URL(presigned.url);
  assert.equal(presignUrl.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(presignUrl.searchParams.get("X-Amz-Expires"), "120");
  assert.match(presignUrl.searchParams.get("X-Amz-Signature") || "", /^[a-f0-9]{64}$/);

  await r2.putObject(key, Buffer.from("hello-r2"));
  const got = await r2.getObject(key);
  assert.equal(got.toString("utf8"), "hello-r2");

  // SeaweedFS drop-in swap via driver: "seaweedfs"
  const seaweed = createObjectStore({
    driver: "seaweedfs",
    endpoint: "http://127.0.0.1:8333",
    bucket: "quant-drive-stage4",
    region: "us-east-1",
    accessKeyId: "SW_KEY",
    secretAccessKey: "SW_SECRET",
    fetchImpl: mockFetch,
  });
  assert.equal(seaweed.driver, "seaweedfs");
  const mp = await seaweed.initMultipart({ tenantId: "tenant-alpha", uploadId: "upl-1" });
  assert.equal(mp.storageUploadId, "r2-mp-123");
  const p1 = await seaweed.putPart({
    tenantId: "tenant-alpha",
    uploadId: "upl-1",
    storageUploadId: mp.storageUploadId,
    partNumber: 1,
    data: Buffer.from("seaweed-chunk"),
  });
  const done = await seaweed.completeMultipart({
    tenantId: "tenant-alpha",
    uploadId: "upl-1",
    storageUploadId: mp.storageUploadId,
    parts: [p1],
  });
  assert.equal(done.etag, '"final-etag"');
  assert.ok(calls.length >= 5);
});

test("7. /mcp exposes scoped read/write/destructive tools and enforces ADR-025 Consent Sheet", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-mcp-"));
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
  });

  try {
    const toolsRes = await apiJson(baseUrl, "/mcp");
    assert.equal(toolsRes.status, 200);
    assert.equal(toolsRes.json.adr, "ADR-025");
    const levels = new Set(toolsRes.json.tools.map((t) => t.accessLevel));
    assert.deepEqual([...levels].sort(), ["destructive", "read", "write"]);

    const drv = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "MCP Drive", kind: "personal" },
    });
    const driveId = drv.json.drive.id;

    // Read tool fails without drive.read scope
    const missingScope = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: { tenantId: "tenant-alpha", userId: "alice", scopes: [] },
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "drive.files.list", arguments: { driveId } },
      },
    });
    assert.equal(missingScope.status, 403);
    assert.equal(missingScope.json.code, "INSUFFICIENT_SCOPE");

    // Write tool fails without Consent Sheet
    const noConsent = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: ALICE,
      body: {
        tool: "drive.folder.create",
        arguments: { driveId, name: "AI-Created" },
      },
    });
    assert.equal(noConsent.status, 403);
    assert.equal(noConsent.json.code, "CONSENT_REQUIRED");
    assert.equal(noConsent.json.details.consentSheet.accessLevel, "write");

    // Write tool succeeds with Consent Sheet
    const withConsent = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: ALICE,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "drive.folder.create",
          arguments: {
            driveId,
            name: "AI-Created",
            consent: { approved: true, consentId: "cns-folder-1", scope: "drive.write" },
          },
        },
      },
    });
    assert.equal(withConsent.status, 200);
    const folderId = withConsent.json.result.folder.id;

    // Destructive tool requires Consent Sheet and succeeds when approved
    const delNoConsent = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: ALICE,
      body: { tool: "drive.file.delete", arguments: { nodeId: folderId } },
    });
    assert.equal(delNoConsent.status, 403);
    assert.equal(delNoConsent.json.details.consentSheet.accessLevel, "destructive");

    const delOk = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: ALICE,
      body: {
        tool: "drive.file.delete",
        arguments: {
          nodeId: folderId,
          consent: { approved: true, consentId: "cns-del-1", scope: "drive.delete" },
        },
      },
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.json.result.deleted, true);
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("8. Web UI static serving, hardened security headers, path-traversal denial & zero-emoji hygiene", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-web-"));
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
  });

  try {
    const assets = [
      { path: "/", mime: "text/html; charset=utf-8", marker: "QuantDrive" },
      { path: "/index.html", mime: "text/html; charset=utf-8", marker: "Immutable Version History" },
      { path: "/styles.css", mime: "text/css; charset=utf-8", marker: "--rail-width" },
      { path: "/app.mjs", mime: "application/javascript; charset=utf-8", marker: "/v1/uploads" },
      { path: "/favicon.svg", mime: "image/svg+xml", marker: "<svg" },
    ];

    const emojiRegex = /\p{Extended_Pictographic}/u;

    for (const asset of assets) {
      const res = await fetch(`${baseUrl}${asset.path}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset.path}`);
      assert.equal(res.headers.get("content-type"), asset.mime);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);

      const text = await res.text();
      assert.ok(text.includes(asset.marker), `${asset.path} missing expected marker "${asset.marker}"`);
      assert.equal(
        emojiRegex.test(text),
        false,
        `${asset.path} must contain zero Unicode emojis per QuantUI hygiene`,
      );
    }

    // Verify key QuantDrive Mobbin UI landmarks exist in index.html
    const html = await (await fetch(`${baseUrl}/`)).text();
    for (const id of [
      "primary-nav",
      "quota-bar-fill",
      "cmdk-trigger-btn",
      "org-switcher-btn",
      "quanti-trigger-btn",
      "view-list-btn",
      "view-grid-btn",
      "upload-drawer",
      "versions-timeline",
      "share-modal",
      "share-allow-download",
      "consent-modal",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `index.html missing required UI landmark #${id}`);
    }

    // HEAD request works for static assets
    const headRes = await fetch(`${baseUrl}/styles.css`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("x-frame-options"), "DENY");
    assert.equal(headRes.headers.get("x-content-type-options"), "nosniff");

    // Wire-level path traversal attempts fail closed with 403 and hardened security headers
    const parsedBase = new URL(baseUrl);
    for (const badPath of ["/../package.json", "/%2e%2e/package.json", "/..%2f..%2fpackage.json", "/%2e%2e%5cpackage.json"]) {
      const badRes = await new Promise((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            hostname: parsedBase.hostname,
            port: Number(parsedBase.port),
            path: badPath,
            method: "GET",
          },
          (res) => {
            res.resume();
            res.on("end", () => resolveReq({ status: res.statusCode, headers: res.headers }));
          },
        );
        req.on("error", rejectReq);
        req.end();
      });
      assert.equal(badRes.status, 403, `Expected 403 for traversal path ${badPath}`);
      assert.equal(badRes.headers["x-frame-options"], "DENY");
      assert.equal(badRes.headers["x-content-type-options"], "nosniff");
    }
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("9. End-to-end UI-to-API workflow: drives, chunked upload, version rollback, share modal & /mcp", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-e2e-"));
  const { app, baseUrl } = await startTestApp({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
  });

  try {
    // 1. Bootstrap personal drive (as UI does on first load)
    const driveRes = await apiJson(baseUrl, "/v1/drives", {
      method: "POST",
      actor: ALICE,
      body: { name: "My Drive", kind: "personal" },
    });
    assert.equal(driveRes.status, 201);
    const driveId = driveRes.json.drive.id;

    // 2. Resumable chunked upload v1 (matches UI uploadFilesChunked flow)
    const v1PartA = Buffer.from("# QuantDrive Spec v1\nSection A\n");
    const v1PartB = Buffer.from("Section B — immutable baseline.\n");
    const v1Full = Buffer.concat([v1PartA, v1PartB]);
    const v1Sha = sha256Hex(v1Full);

    const initV1 = await apiJson(baseUrl, "/v1/uploads", {
      method: "POST",
      actor: ALICE,
      body: {
        driveId,
        fileName: "spec.md",
        mimeType: "text/markdown",
        expectedSizeBytes: v1Full.length,
        expectedSha256: v1Sha,
        chunkSizeBytes: v1PartA.length,
      },
    });
    assert.equal(initV1.status, 201);
    const up1 = initV1.json.upload.id;

    for (const [partNum, buf] of [
      [1, v1PartA],
      [2, v1PartB],
    ]) {
      const partRes = await fetch(`${baseUrl}/v1/uploads/${up1}/parts/${partNum}`, {
        method: "PUT",
        headers: {
          ...actorHeaders(ALICE),
          "content-type": "application/octet-stream",
          "x-part-sha256": sha256Hex(buf),
        },
        body: buf,
      });
      assert.equal(partRes.status, 200);
    }

    const doneV1 = await apiJson(baseUrl, `/v1/uploads/${up1}/complete`, {
      method: "POST",
      actor: ALICE,
      body: { expectedSha256: v1Sha },
    });
    assert.equal(doneV1.status, 200);
    const nodeId = doneV1.json.node.id;
    assert.equal(doneV1.json.version.versionNum, 1);

    // 3. Upload v2 against existing nodeId (Inspector "New version" action)
    const v2Bytes = Buffer.from("# QuantDrive Spec v2\nUpdated draft.\n");
    const v2Res = await apiJson(baseUrl, `/v1/files/${nodeId}/content`, {
      method: "PUT",
      actor: ALICE,
      body: {
        mimeType: "text/markdown",
        contentBase64: v2Bytes.toString("base64"),
      },
    });
    assert.equal(v2Res.status, 201);
    assert.equal(v2Res.json.version.versionNum, 2);

    // 4. 1-Click Rollback to v1 creates immutable v3 pointing to v1 blob
    const rollbackRes = await apiJson(baseUrl, `/v1/files/${nodeId}/versions/1/restore`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.json.version.versionNum, 3);
    assert.equal(rollbackRes.json.version.blobSha256, v1Sha);

    // Verify quota updated on /v1/drives
    const drivesAfter = await apiJson(baseUrl, "/v1/drives", { actor: ALICE });
    assert.equal(drivesAfter.status, 200);
    assert.ok(drivesAfter.json.drives[0].usedBytes > 0);

    // 5. Share Link Modal flow: create view-only link, verify download blocked, then revoke
    const shareRes = await apiJson(baseUrl, "/v1/shares", {
      method: "POST",
      actor: ALICE,
      body: {
        nodeId,
        role: "viewer",
        expiresInSeconds: 3600,
        allowDownload: false,
      },
    });
    assert.equal(shareRes.status, 201);
    const { share, token } = shareRes.json;

    const resolveMeta = await apiJson(baseUrl, `/v1/shares/resolve/${token}`);
    assert.equal(resolveMeta.status, 200);
    assert.equal(resolveMeta.json.node.name, "spec.md");
    assert.equal(resolveMeta.json.share.allowDownload, false);

    const resolveDl = await apiJson(baseUrl, `/v1/shares/resolve/${token}?download=1`);
    assert.equal(resolveDl.status, 403);
    assert.equal(resolveDl.json.code, "DOWNLOAD_DISABLED");

    const revokeRes = await apiJson(baseUrl, `/v1/shares/${share.id}/revoke`, {
      method: "POST",
      actor: ALICE,
    });
    assert.equal(revokeRes.status, 200);

    const afterRevoke = await apiJson(baseUrl, `/v1/shares/resolve/${token}`);
    assert.equal(afterRevoke.status, 410);
    assert.equal(afterRevoke.json.code, "SHARE_REVOKED");

    // 6. Quanti AI /mcp read + Consent Sheet write flow
    const mcpList = await apiJson(baseUrl, "/mcp", {
      method: "POST",
      actor: ALICE,
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "drive.files.list", arguments: { q: "spec" } },
      },
    });
    assert.equal(mcpList.status, 200);
    assert.equal(mcpList.json.result.nodes.length, 1);
    assert.equal(mcpList.json.result.nodes[0].id, nodeId);

    // Search via /v1/files?q=
    const searchRes = await apiJson(baseUrl, "/v1/files?q=spec", { actor: ALICE });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.nodes.length, 1);

    // Share ACL with Bob -> Bob sees file in tenant-wide /v1/files ("Shared with me")
    const grantBob = await apiJson(baseUrl, `/v1/files/${nodeId}/acl`, {
      method: "POST",
      actor: ALICE,
      body: { principalType: "user", principalId: "bob", role: "viewer" },
    });
    assert.equal(grantBob.status, 200);
    const bobFiles = await apiJson(baseUrl, "/v1/files", { actor: BOB });
    assert.equal(bobFiles.status, 200);
    assert.equal(bobFiles.json.nodes.length, 1);
    assert.equal(bobFiles.json.nodes[0].effectiveRole, "viewer");
  } finally {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
