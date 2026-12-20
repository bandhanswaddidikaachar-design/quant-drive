import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDriveServer } from "../src/server.mjs";
import { base64url, createTestAuth } from "./auth-helper.mjs";

const ALICE = { tenantId: "tenant-alpha", userId: "alice", groups: ["eng"], scopes: ["drive.read", "drive.write", "drive.share", "drive.delete"] };
const EVE = { tenantId: "tenant-beta", userId: "eve", groups: ["eng"], scopes: ["drive.read", "drive.write"] };

async function startApp() {
  const workDir = mkdtempSync(join(tmpdir(), "quant-drive-auth-"));
  const testAuth = createTestAuth({ audience: "quant-drive" });
  const app = createDriveServer({
    dbPath: join(workDir, "drive.sqlite"),
    blobRoot: join(workDir, "blobs"),
    auth: testAuth.authOptions,
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  async function cleanup() {
    await app.close();
    rmSync(workDir, { recursive: true, force: true });
  }
  return { app, baseUrl, testAuth, cleanup };
}

function rawToken(header, payload, signature = "sig") {
  return `${base64url(header)}.${base64url(payload)}.${signature}`;
}

function claimsFor(actor, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://id.quantmail.in/oidc",
    aud: "quant-drive",
    sub: actor.userId,
    email: `${actor.userId}@${actor.tenantId}.example`,
    tenant_id: actor.tenantId,
    groups: actor.groups ?? [],
    scope: (actor.scopes ?? []).join(" "),
    iat: now,
    nbf: now - 5,
    exp: now + 300,
    ...overrides,
  };
}

const PROTECTED_ROUTES = [
  ["GET", "/v1/drives"],
  ["POST", "/v1/drives"],
  ["GET", "/v1/files"],
  ["POST", "/v1/files"],
  ["GET", "/v1/files/node-1"],
  ["PATCH", "/v1/files/node-1"],
  ["DELETE", "/v1/files/node-1"],
  ["GET", "/v1/files/node-1/content"],
  ["PUT", "/v1/files/node-1/content"],
  ["GET", "/v1/files/node-1/versions"],
  ["GET", "/v1/uploads/up-1"],
  ["POST", "/v1/uploads"],
  ["POST", "/v1/shares"],
  ["GET", "/v1/shares?nodeId=node-1"],
  ["POST", "/v1/shares/sh-1/revoke"],
  ["GET", "/mcp"],
  ["GET", "/mcp/tools"],
  ["POST", "/mcp"],
];

test("every protected route returns exact 401 JSON for missing, garbage, spoofed-header and forged tokens", async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const algNone = rawToken({ alg: "none", typ: "JWT", kid: "rsa-test-1" }, claimsFor(ALICE, { exp: Math.floor(Date.now() / 1000) + 300 }), "");
    const spoofedHeaders = {
      "x-quant-tenant": "tenant-alpha",
      "x-quant-user": "admin",
      "x-quant-groups": "admin,eng",
      "x-quant-scopes": "drive.read drive.write drive.share drive.delete",
      "content-type": "application/json",
    };
    const auth = (value) => ({ authorization: `Bearer ${value}` });
    const scenarios = [
      ["missing token", {}],
      ["garbage bearer", auth("not-a-jwt")],
      ["junk signature", auth("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.invalid")],
      ["spoofed x-quant headers", spoofedHeaders],
      ["alg none", auth(algNone)],
      ["wrong scheme", { authorization: "Basic YWRtaW46YWRtaW4=" }],
      ["unknown kid", auth(rawToken({ alg: "RS256", typ: "JWT", kid: "nope" }, claimsFor(ALICE)))],
    ];

    for (const [method, path] of PROTECTED_ROUTES) {
      for (const [label, headers] of scenarios) {
        const res = await fetch(`${baseUrl}${path}`, {
          method,
          headers: { "content-type": "application/json", ...headers },
          body: method === "GET" ? undefined : "{}",
        });
        const text = await res.text();
        assert.equal(res.status, 401, `${method} ${path} [${label}] expected 401, got ${res.status}`);
        assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
        assert.equal(text, '{"error":"unauthorized"}', `${method} ${path} [${label}] body`);
        assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      }
    }
  } finally {
    await cleanup();
  }
});

test("invalid signatures, claims and algorithm-confusion tokens fail closed", async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const now = Math.floor(Date.now() / 1000);
    const token = testAuth.signToken(ALICE);
    const [h, p, s] = token.split(".");
    const tamperedPayload = base64url({ ...claimsFor(ALICE), tenant_id: "tenant-beta", sub: "eve" });
    const badSig = `${h}.${tamperedPayload}.${s}`;
    const publicKeyPem = testAuth.publicKeyPem();
    const hsInput = `${base64url({ alg: "HS256", typ: "JWT", kid: "rsa-test-1" })}.${base64url(claimsFor(ALICE))}`;
    const hs256 = `${hsInput}.${createHmac("sha256", publicKeyPem).update(hsInput).digest("base64url")}`;
    const cases = [
      ["expired", testAuth.signToken(ALICE, { exp: now - 120 })],
      ["future nbf", testAuth.signToken(ALICE, { nbf: now + 600 })],
      ["wrong audience", testAuth.signToken(ALICE, { aud: "some-other-client" })],
      ["wrong issuer", testAuth.signToken(ALICE, { iss: "https://evil.example/oidc" })],
      ["missing sub", testAuth.signToken(ALICE, { sub: "" })],
      ["missing exp", testAuth.signToken(ALICE, { exp: undefined })],
      ["tampered payload", badSig],
      ["alg none", rawToken({ alg: "none", typ: "JWT", kid: "rsa-test-1" }, claimsFor(ALICE), "")],
      ["missing kid", rawToken({ alg: "RS256", typ: "JWT" }, claimsFor(ALICE))],
      ["embedded jwk header", rawToken({ alg: "RS256", typ: "JWT", kid: "rsa-test-1", jwk: {} }, claimsFor(ALICE))],
      ["HS256 public-key confusion", hs256],
    ];
    for (const [label, bearer] of cases) {
      const res = await fetch(`${baseUrl}/v1/drives`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(res.status, 401, `${label} must be 401`);
      assert.equal(await res.text(), '{"error":"unauthorized"}');
    }
  } finally {
    await cleanup();
  }
});

test("valid RS256 and ES256 tokens authenticate and identity comes only from verified claims", async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const aliceToken = testAuth.signToken(ALICE);
    const evToken = testAuth.signEsToken(EVE);

    const createAlice = await fetch(`${baseUrl}/v1/drives`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "Alice Drive", kind: "personal" }),
    });
    assert.equal(createAlice.status, 201);
    const createEve = await fetch(`${baseUrl}/v1/drives`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${evToken}` },
      body: JSON.stringify({ name: "Eve Drive", kind: "personal" }),
    });
    assert.equal(createEve.status, 201);

    // Spoofed x-quant-* headers must be ignored even with a valid token.
    const list = await fetch(`${baseUrl}/v1/drives`, {
      headers: {
        authorization: `Bearer ${aliceToken}`,
        "x-quant-tenant": "tenant-beta",
        "x-quant-user": "eve",
        "x-quant-groups": "admin",
        "x-quant-scopes": "drive.delete",
      },
    });
    assert.equal(list.status, 200);
    const body = await list.json();
    assert.equal(body.drives.length, 1);
    assert.equal(body.drives[0].name, "Alice Drive");
    assert.equal(body.drives[0].tenantId, "tenant-alpha");
  } finally {
    await cleanup();
  }
});

test("JWKS discovery is cached and key rotation refreshes keys on unknown kid", async () => {
  const { baseUrl, testAuth, cleanup } = await startApp();
  try {
    const first = await fetch(`${baseUrl}/v1/drives`, { headers: { authorization: `Bearer ${testAuth.signToken(ALICE)}` } });
    assert.equal(first.status, 200);
    const fetchesAfterFirst = testAuth.getJwksFetches();
    const second = await fetch(`${baseUrl}/v1/drives`, { headers: { authorization: `Bearer ${testAuth.signToken(ALICE)}` } });
    assert.equal(second.status, 200);
    assert.equal(testAuth.getJwksFetches(), fetchesAfterFirst, "JWKS cache must be reused");

    testAuth.rotateKey("rsa-test-2");
    const rotated = await fetch(`${baseUrl}/v1/drives`, { headers: { authorization: `Bearer ${testAuth.signWithRotated(ALICE)}` } });
    assert.equal(rotated.status, 200);
    assert.ok(testAuth.getJwksFetches() > fetchesAfterFirst, "unknown kid must trigger JWKS refresh");
  } finally {
    await cleanup();
  }
});

test("health, static shell and share-link resolution stay public", async () => {
  const { baseUrl, cleanup } = await startApp();
  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthz = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthz.status, 200);
    const html = await fetch(`${baseUrl}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /QuantDrive/);
    const share = await fetch(`${baseUrl}/v1/shares/resolve/not-a-real-token`);
    assert.notEqual(share.status, 401);
  } finally {
    await cleanup();
  }
});
