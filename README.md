# QuantDrive (`quant-drive`)

Sovereign Cloud Drive metadata, immutable versioned blobs, fine-grained ACLs, expiring share links, resumable chunked uploads, and Cloudflare R2 / SeaweedFS S3v4 object storage adapter for Quantrinity.

Built strictly outside `quant-platform` per **ADR-031**, licensed under **Apache-2.0**, and aligned with **OpenCloud** (`Apache-2.0`) and **SeaweedFS** (`Apache-2.0`).

## Architecture (`services/drive-core`)

1. **Zero-Dependency Node 24 ESM + `node:sqlite` WAL + Isolated Postgres DDL (`db/001_drive_schema.sql`)**:
   - Uses Node.js 24 built-ins only (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:path`, `node:url`) per **ADR-011**.
   - SQLite runs with `PRAGMA journal_mode = WAL`, `PRAGMA synchronous = FULL`, `PRAGMA foreign_keys = ON`, and immutability triggers protecting `file_versions` and `audit_events`.
   - Isolated PostgreSQL schema `quant_drive` with strict fail-closed Row-Level Security (`app.current_tenant`) and zero cross-schema foreign keys.

2. **Durable Tenant-Isolated Tree, Immutable Versions & Rollback**:
   - Drives (`personal`, `space`, `org`), nested folders, and files are persisted durably in SQLite WAL / Postgres.
   - Every content upload creates an immutable `file_versions` row (`version_num`, `blob_sha256`, `object_key`, `size_bytes`).
   - Restoring a previous version appends a **new immutable version** (`restored_from_version_id`) without mutating or deleting history.

3. **Fail-Closed ACLs & Expiring Share Links**:
   - Role hierarchy: `viewer` < `editor` < `owner` with folder-to-child inheritance and expiry support.
   - Cross-tenant and unauthorized accesses fail closed with `403`.
   - Share links store SHA-256 token hashes, enforce optional password & expiry timestamps, support instant revocation (`410 SHARE_REVOKED`), and enforce `allow_download`.

4. **Resumable Chunked Upload Sessions (`init -> part -> complete / abort`)**:
   - Verifies per-part SHA-256 and full-object SHA-256 before committing a content-addressed blob and file version.
   - Aborted or expired sessions fail closed and clean up staging parts.

5. **`ObjectStoreAdapter` Contract (`local` & `r2` / `seaweedfs` S3v4)**:
   - `LocalDiskObjectStore`: content-addressed local blob store (`tenants/<tenant_id>/blobs/<sha256[0:2]>/<sha256>`) for dev/CI.
   - `R2S3SigV4ObjectStore`: zero-dependency AWS Signature Version 4 (`AWS4-HMAC-SHA256`) adapter for Cloudflare R2 and SeaweedFS S3 gateways, including presigned URL generation.

6. **HTTP API & Scoped `/mcp` Endpoint (ADR-025)**:
   - `GET /health` (`/healthz`), `/v1/drives`, `/v1/files`, `/v1/uploads`, `/v1/shares`, and `/mcp` (`read` / `write` / `destructive` tool descriptors with mandatory ADR-025 Consent Sheet approval for mutating & destructive actions).

## Quickstart

```bash
# Run test suite (node --test)
npm test

# Start drive-core server (default http://127.0.0.1:4210)
npm start
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `QUANT_DRIVE_PORT` | `4210` | HTTP server port |
| `QUANTID_ISSUER` | `https://id.quantmail.in/oidc` | QuantID OIDC issuer (discovery + JWKS) |
| `QUANTID_CLIENT_ID` | — (**required**) | Accepted JWT `aud` value(s), comma-separated; protected routes fail closed without it |
| `QUANTID_ALLOWED_ALGS` | `ES256,RS256` | JWT algorithm allowlist intersected with IdP discovery |
| `QUANTID_CLOCK_TOLERANCE_SEC` | `30` | Allowed clock skew for `exp`/`nbf`/`iat` |
| `QUANTID_COOKIE_NAME` | — | Optional cookie fallback if an app session cookie is configured |
| `QUANT_DRIVE_BIND` | `127.0.0.1` | Bind address |
| `QUANT_DRIVE_DB_PATH` | `./data/quant-drive-core.sqlite` | SQLite WAL database path |
| `QUANT_DRIVE_STORAGE_DRIVER` | `local` | Object store driver (`local`, `r2`, `seaweedfs`) |
| `QUANT_DRIVE_BLOB_ROOT` | `./data/blobs` | Content-addressed blob root for `local` driver |
| `QUANT_DRIVE_S3_ENDPOINT` | — | Cloudflare R2 or SeaweedFS S3 endpoint URL |
| `QUANT_DRIVE_S3_BUCKET` | `quant-drive` | S3/R2 bucket name |
| `QUANT_DRIVE_S3_REGION` | `auto` | S3/R2 region (`auto` for R2) |
| `QUANT_DRIVE_S3_ACCESS_KEY_ID` | — | S3/R2 SigV4 access key ID |
| `QUANT_DRIVE_S3_SECRET_ACCESS_KEY` | — | S3/R2 SigV4 secret access key |

### Authentication

All `/v1/*` and `/mcp` routes require a verified QuantID bearer JWT
(`Authorization: Bearer <token>`). Identity (`tenantId`, `userId`, `groups`,
`scopes`) is derived only from verified claims (`sub` = user, `email` domain or
`tenant_id`/`org_id` claim = tenant, `groups`, `scope`). Raw `x-quant-tenant` /
`x-quant-user` / `x-quant-groups` / `x-quant-scopes` headers are ignored. Missing or
invalid tokens return `401 {"error":"unauthorized"}`. Public: `GET /health`,
`GET /healthz`, static UI assets, and capability-token share resolution
`GET|POST /v1/shares/resolve/:token`.
