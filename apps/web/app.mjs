/**
 * QuantDrive Web UI — Zero-Dependency ESM Client
 * Wired interactively to drive-core HTTP APIs:
 *   /health, /v1/drives, /v1/files, /v1/uploads, /v1/shares, /mcp
 */

const CHUNK_SIZE_BYTES = 256 * 1024;
const CONSENT_TTL_SECONDS = 300;

const IDENTITIES = [
  {
    id: "alice-alpha",
    userId: "alice",
    displayName: "Alice Sharma",
    handle: "@alice@quantmail.in",
    tenantId: "tenant-alpha",
    orgName: "Acme Corp",
    roleLabel: "Owner",
    initials: "AS",
    groups: ["eng"],
    scopes: ["drive.read", "drive.write", "drive.share", "drive.delete"],
  },
  {
    id: "bob-alpha",
    userId: "bob",
    displayName: "Bob Verma",
    handle: "@bob@quantmail.in",
    tenantId: "tenant-alpha",
    orgName: "Acme Corp",
    roleLabel: "Member",
    initials: "BV",
    groups: ["design"],
    scopes: ["drive.read", "drive.write"],
  },
  {
    id: "eve-beta",
    userId: "eve",
    displayName: "Eve Kapoor",
    handle: "@eve@betalabs.in",
    tenantId: "tenant-beta",
    orgName: "Beta Labs",
    roleLabel: "Owner",
    initials: "EK",
    groups: ["eng"],
    scopes: ["drive.read", "drive.write", "drive.share", "drive.delete"],
  },
];

// Consumer ecosystem apps only (ADR-020: zero ops/admin links in consumer apps)
const ECOSYSTEM_APPS = [
  { id: "drive", name: "QuantDrive", icon: "folder", current: true },
  { id: "docs", name: "QuantDocs", icon: "doc", current: false },
  { id: "mail", name: "QuantMail", icon: "mail", current: false },
  { id: "quanty", name: "Quanty", icon: "sparkle", current: false },
  { id: "git", name: "QuantGit", icon: "code", current: false },
  { id: "pay", name: "QuantPay", icon: "shield", current: false },
];

const state = {
  actor: IDENTITIES[0],
  storageDriver: "local",
  drives: [],
  activeDriveId: null,
  nav: "my-drive", // my-drive | shared | recent | trash
  folderStack: [], // [{ id, name }]
  nodes: [],
  recentFiles: [],
  selectedNodeId: null,
  selectedNode: null,
  selectedVersions: [],
  selectedAcl: [],
  inspectorTab: "versions",
  inspectorOpen: window.innerWidth >= 1180,
  viewMode: "list", // list | grid
  sortBy: "name",
  searchQuery: "",
  hideQuickAccess: false,
  uploads: [],
  shareModalNode: null,
  shareLinks: [],
  lastCreatedToken: null,
  lastCreatedPassword: "",
  promptContext: null,
  mcpTools: [],
  quantiTier: "mantle",
  quantiContextDetached: false,
  quantiMessages: [],
  pendingConsent: null,
  consentTimerId: null,
  cmdkActiveIdx: 0,
  cmdkEntries: [],
};

// --- MIT SVG Icons ---

function svgIcon(kind, size = 16) {
  const base = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
  switch (kind) {
    case "folder":
      return `<svg ${base}><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`;
    case "doc":
      return `<svg ${base}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
    case "sheet":
      return `<svg ${base}><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/></svg>`;
    case "code":
      return `<svg ${base}><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
    case "pdf":
      return `<svg ${base}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h2a2 2 0 0 1 0 4H8v-4z"/></svg>`;
    case "file":
      return `<svg ${base}><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;
    case "share":
      return `<svg ${base}><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;
    case "history":
      return `<svg ${base}><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>`;
    case "download":
      return `<svg ${base}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    case "trash":
      return `<svg ${base}><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`;
    case "drive":
      return `<svg ${base}><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/></svg>`;
    case "chevron-right":
      return `<svg ${base}><path d="m9 18 6-6-6-6"/></svg>`;
    case "shield":
      return `<svg ${base}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/></svg>`;
    case "warning":
      return `<svg ${base}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;
    case "mail":
      return `<svg ${base}><rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>`;
    case "sparkle":
      return `<svg ${base}><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/></svg>`;
    case "command":
      return `<svg ${base}><path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/></svg>`;
    case "rotate":
      return `<svg ${base}><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
    case "lock":
      return `<svg ${base}><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
    default:
      return `<svg ${base}><circle cx="12" cy="12" r="9"/></svg>`;
  }
}

function classifyNodeVisual(node) {
  if (!node) return { cls: "ftype-binary", icon: "file", label: "Item" };
  if (node.kind === "folder") return { cls: "ftype-folder", icon: "folder", label: "Folder" };
  const name = String(node.name || "").toLowerCase();
  const mime = String(node.mimeType || "").toLowerCase();
  if (mime.includes("pdf") || name.endsWith(".pdf")) return { cls: "ftype-pdf", icon: "pdf", label: "PDF" };
  if (mime.includes("csv") || name.endsWith(".csv") || name.endsWith(".xlsx")) {
    return { cls: "ftype-sheet", icon: "sheet", label: "Sheet" };
  }
  if (
    mime.includes("json") ||
    mime.includes("javascript") ||
    name.endsWith(".json") ||
    name.endsWith(".js") ||
    name.endsWith(".mjs") ||
    name.endsWith(".ts") ||
    name.endsWith(".sql")
  ) {
    return { cls: "ftype-code", icon: "code", label: "Code" };
  }
  if (mime.startsWith("text/") || name.endsWith(".md") || name.endsWith(".txt") || name.endsWith(".docx")) {
    return { cls: "ftype-doc", icon: "doc", label: "Document" };
  }
  return { cls: "ftype-binary", icon: "file", label: "File" };
}

// --- Utilities ---

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`;
}

function formatDate(iso) {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatCountdown(seconds) {
  const clamped = Math.max(0, Math.floor(seconds));
  const m = String(Math.floor(clamped / 60)).padStart(2, "0");
  const s = String(clamped % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type === "error" ? "error" : ""}`;
  el.textContent = message;
  container.appendChild(el);
  window.setTimeout(() => {
    el.remove();
  }, 3600);
}

// Pure-JS SHA-256 fallback for environments where crypto.subtle is unavailable
function sha256FallbackHex(bytes) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = bytes.length * 8;
  const padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(bytes.length + 1 + padLen + 8);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((W[i - 15] >>> 7) | (W[i - 15] << 25)) ^ ((W[i - 15] >>> 18) | (W[i - 15] << 14)) ^ (W[i - 15] >>> 3);
      const s1 = ((W[i - 2] >>> 17) | (W[i - 2] << 15)) ^ ((W[i - 2] >>> 19) | (W[i - 2] << 13)) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H, (x) => x.toString(16).padStart(8, "0")).join("");
}

async function computeSha256Hex(uint8) {
  if (window.crypto && window.crypto.subtle) {
    const digest = await window.crypto.subtle.digest("SHA-256", uint8);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256FallbackHex(uint8);
}

// --- HTTP API Client ---

function actorHeaders(extra = {}) {
  return {
    "x-quant-tenant": state.actor.tenantId,
    "x-quant-user": state.actor.userId,
    "x-quant-groups": state.actor.groups.join(","),
    "x-quant-scopes": state.actor.scopes.join(" "),
    ...extra,
  };
}

async function apiRequest(path, { method = "GET", body = undefined, headers = {}, rawBody = false } = {}) {
  const reqHeaders = actorHeaders(headers);
  let payload = body;
  if (body !== undefined && !rawBody) {
    reqHeaders["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(path, { method, headers: reqHeaders, body: payload });
  const contentType = res.headers.get("content-type") || "";
  const data = contentType.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data?.code || data?.error || "HTTP_ERROR";
    err.details = data?.details;
    throw err;
  }
  return data;
}

// --- Data Loading ---

async function loadHealth() {
  try {
    const health = await fetch("/health").then((r) => r.json());
    state.storageDriver = health.storage_driver || "local";
    document.getElementById("storage-driver-badge").textContent = state.storageDriver;
  } catch {
    // non-fatal
  }
}

async function loadMcpCatalog() {
  try {
    const data = await fetch("/mcp").then((r) => r.json());
    state.mcpTools = Array.isArray(data.tools) ? data.tools : [];
    renderMcpCatalog();
  } catch {
    state.mcpTools = [];
  }
}

async function loadDrives({ ensurePersonal = true } = {}) {
  const res = await apiRequest("/v1/drives");
  let drives = Array.isArray(res.drives) ? res.drives : [];
  if (drives.length === 0 && ensurePersonal && state.actor.scopes.includes("drive.write")) {
    const created = await apiRequest("/v1/drives", {
      method: "POST",
      body: { name: `${state.actor.userId === "alice" ? "My Drive" : `${state.actor.displayName.split(" ")[0]}'s Drive`}`, kind: "personal" },
    });
    drives = [created.drive];
  }
  state.drives = drives;
  if (!state.activeDriveId || !drives.some((d) => d.id === state.activeDriveId)) {
    state.activeDriveId = drives[0]?.id || null;
    state.folderStack = [];
  }
  renderDrivesAndQuota();
}

async function loadNodes() {
  let nodes = [];
  if (state.searchQuery.trim()) {
    const q = encodeURIComponent(state.searchQuery.trim());
    const res = await apiRequest(`/v1/files?q=${q}`);
    nodes = res.nodes || [];
  } else if (state.nav === "trash") {
    const res = await apiRequest("/v1/files?includeTrashed=true");
    nodes = (res.nodes || []).filter((n) => Boolean(n.trashedAt));
  } else if (state.nav === "recent") {
    const res = await apiRequest("/v1/files?kind=file");
    nodes = (res.nodes || []).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  } else if (state.nav === "shared") {
    const res = await apiRequest("/v1/files");
    const ownedDriveIds = new Set(
      state.drives.filter((d) => d.ownerId === state.actor.userId && d.kind === "personal").map((d) => d.id),
    );
    nodes = (res.nodes || []).filter(
      (n) => n.createdBy !== state.actor.userId || !ownedDriveIds.has(n.driveId),
    );
  } else {
    if (!state.activeDriveId) {
      nodes = [];
    } else {
      const parentId = state.folderStack.length > 0 ? state.folderStack[state.folderStack.length - 1].id : "root";
      const res = await apiRequest(
        `/v1/files?driveId=${encodeURIComponent(state.activeDriveId)}&parentId=${encodeURIComponent(parentId)}`,
      );
      nodes = res.nodes || [];
    }
  }

  state.nodes = sortNodes(nodes);

  // Also fetch recent files for Quick Access strip on My Drive root
  if (state.nav === "my-drive" && state.folderStack.length === 0 && !state.searchQuery.trim()) {
    try {
      const recentRes = await apiRequest("/v1/files?kind=file");
      state.recentFiles = (recentRes.nodes || [])
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, 4);
    } catch {
      state.recentFiles = [];
    }
  } else {
    state.recentFiles = [];
  }

  renderBreadcrumbs();
  renderQuickAccess();
  renderFiles();
  renderSearchBanner();

  // Refresh selected node if still present
  if (state.selectedNodeId) {
    const match = state.nodes.find((n) => n.id === state.selectedNodeId);
    if (match) {
      await selectNode(match.id, { openInspectorOnMobile: false });
    } else {
      clearSelection();
    }
  }
}

function sortNodes(nodes) {
  const copy = [...nodes];
  copy.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    if (state.sortBy === "updated") return String(b.updatedAt).localeCompare(String(a.updatedAt));
    if (state.sortBy === "size") return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    return String(a.name).localeCompare(String(b.name));
  });
  return copy;
}

async function refreshAll() {
  await loadDrives();
  await loadNodes();
}

// --- Inspector & Immutable Version History ---

function clearSelection() {
  state.selectedNodeId = null;
  state.selectedNode = null;
  state.selectedVersions = [];
  state.selectedAcl = [];
  renderInspector();
  renderQuantiMeta();
}

async function selectNode(nodeId, { openInspectorOnMobile = true } = {}) {
  state.selectedNodeId = nodeId;
  if (openInspectorOnMobile && window.innerWidth < 1180) {
    state.inspectorOpen = true;
    syncInspectorVisibility();
  }
  try {
    const nodeRes = await apiRequest(`/v1/files/${encodeURIComponent(nodeId)}`);
    state.selectedNode = nodeRes.node;
    const promises = [
      apiRequest(`/v1/files/${encodeURIComponent(nodeId)}/acl`).then((r) => r.acl || []).catch(() => []),
    ];
    if (state.selectedNode.kind === "file") {
      promises.push(
        apiRequest(`/v1/files/${encodeURIComponent(nodeId)}/versions`).then((r) => r.versions || []).catch(() => []),
      );
    } else {
      promises.push(Promise.resolve([]));
    }
    const [acl, versions] = await Promise.all(promises);
    state.selectedAcl = acl;
    state.selectedVersions = versions;
    state.quantiContextDetached = false;
  } catch (err) {
    showToast(err.message, "error");
    return;
  }
  renderFiles();
  renderInspector();
  renderQuantiMeta();
}

async function handleRestoreVersion(nodeId, versionNum) {
  try {
    const res = await apiRequest(`/v1/files/${encodeURIComponent(nodeId)}/versions/${versionNum}/restore`, {
      method: "POST",
    });
    showToast(`Restored v${versionNum} as immutable head v${res.version.versionNum}`);
    await refreshAll();
    await selectNode(nodeId, { openInspectorOnMobile: false });
  } catch (err) {
    showToast(`Rollback failed: ${err.message}`, "error");
  }
}

async function handleDownloadFile(nodeId, versionNum = null) {
  try {
    const suffix = versionNum ? `?version=${encodeURIComponent(versionNum)}` : "";
    const res = await fetch(`/v1/files/${encodeURIComponent(nodeId)}/content${suffix}`, {
      headers: actorHeaders(),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.message || `Download failed (${res.status})`);
    }
    const blob = await res.blob();
    const node = state.nodes.find((n) => n.id === nodeId) || state.selectedNode;
    const baseName = node?.name || "download.bin";
    const fileName = versionNum ? `v${versionNum}-${baseName}` : baseName;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Downloaded ${fileName}`);
  } catch (err) {
    showToast(err.message, "error");
  }
}

// --- Chunked Resumable Uploads (/v1/uploads) ---

async function uploadFilesChunked(fileList, { targetNodeId = null } = {}) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  if (!targetNodeId && !state.activeDriveId) {
    await loadDrives();
  }
  const driveId = state.activeDriveId;
  const parentId = state.folderStack.length > 0 ? state.folderStack[state.folderStack.length - 1].id : null;

  const drawer = document.getElementById("upload-drawer");
  drawer.hidden = false;
  drawer.classList.remove("collapsed");

  for (const file of files) {
    const entry = {
      localId: `up_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      uploadId: null,
      name: file.name,
      totalBytes: file.size,
      uploadedBytes: 0,
      partsTotal: Math.max(1, Math.ceil(file.size / CHUNK_SIZE_BYTES)),
      partsDone: 0,
      status: "hashing",
      error: null,
      aborted: false,
    };
    state.uploads.unshift(entry);
    renderUploadDrawer();

    try {
      const arrayBuf = await file.arrayBuffer();
      const fullBytes = new Uint8Array(arrayBuf);
      const fullSha = await computeSha256Hex(fullBytes);

      entry.status = "initiating";
      renderUploadDrawer();

      const initPayload = targetNodeId
        ? {
            nodeId: targetNodeId,
            fileName: file.name,
            mimeType: file.type || "application/octet-stream",
            expectedSizeBytes: fullBytes.length,
            expectedSha256: fullSha,
            chunkSizeBytes: CHUNK_SIZE_BYTES,
          }
        : {
            driveId,
            parentId,
            fileName: file.name,
            mimeType: file.type || "application/octet-stream",
            expectedSizeBytes: fullBytes.length,
            expectedSha256: fullSha,
            chunkSizeBytes: CHUNK_SIZE_BYTES,
          };

      const initRes = await apiRequest("/v1/uploads", {
        method: "POST",
        body: initPayload,
      });
      entry.uploadId = initRes.upload.id;
      entry.status = "uploading";
      renderUploadDrawer();

      for (let partIndex = 0; partIndex < entry.partsTotal; partIndex += 1) {
        if (entry.aborted) {
          throw Object.assign(new Error("Upload cancelled"), { code: "ABORTED" });
        }
        const start = partIndex * CHUNK_SIZE_BYTES;
        const end = Math.min(fullBytes.length, start + CHUNK_SIZE_BYTES);
        const slice = fullBytes.slice(start, end);
        const partSha = await computeSha256Hex(slice);

        await apiRequest(`/v1/uploads/${encodeURIComponent(entry.uploadId)}/parts/${partIndex + 1}`, {
          method: "PUT",
          rawBody: true,
          body: slice,
          headers: {
            "content-type": "application/octet-stream",
            "x-part-sha256": partSha,
          },
        });

        entry.partsDone = partIndex + 1;
        entry.uploadedBytes = end;
        renderUploadDrawer();
      }

      if (entry.aborted) {
        throw Object.assign(new Error("Upload cancelled"), { code: "ABORTED" });
      }

      entry.status = "committing";
      renderUploadDrawer();

      const completed = await apiRequest(`/v1/uploads/${encodeURIComponent(entry.uploadId)}/complete`, {
        method: "POST",
        body: { expectedSha256: fullSha },
      });

      entry.status = "completed";
      entry.versionNum = completed.version?.versionNum || 1;
      renderUploadDrawer();
      showToast(`Uploaded ${completed.node.name} (v${entry.versionNum}, SHA-256 verified)`);
      await refreshAll();
      await selectNode(completed.node.id, { openInspectorOnMobile: false });
    } catch (err) {
      if (entry.aborted) {
        entry.status = "aborted";
      } else {
        entry.status = "error";
        entry.error = err.message;
        showToast(`Upload failed for ${file.name}: ${err.message}`, "error");
      }
      renderUploadDrawer();
    }
  }
}

async function abortUploadEntry(localId) {
  const entry = state.uploads.find((u) => u.localId === localId);
  if (!entry) return;
  entry.aborted = true;
  if (entry.uploadId && entry.status !== "completed" && entry.status !== "aborted") {
    try {
      await apiRequest(`/v1/uploads/${encodeURIComponent(entry.uploadId)}/abort`, { method: "POST" });
    } catch {
      // ignore if already completed/aborted
    }
  }
  entry.status = "aborted";
  renderUploadDrawer();
  showToast(`Aborted upload for ${entry.name}`);
}

// --- Sample Workspace Seeder (Uses Real HTTP APIs) ---

async function seedSampleWorkspace() {
  try {
    if (!state.activeDriveId) await loadDrives();
    const driveId = state.activeDriveId;
    const parentId = state.folderStack.length > 0 ? state.folderStack[state.folderStack.length - 1].id : null;

    await apiRequest("/v1/files", {
      method: "POST",
      body: { kind: "folder", driveId, parentId, name: "Architecture Specs" },
    });

    const v1Bytes = new TextEncoder().encode("# QuantDrive RFC v1\n\nInitial draft: SQLite WAL + Cloudflare R2 S3v4.\n");
    const v2Bytes = new TextEncoder().encode("# QuantDrive RFC v2\n\nAdded immutable version history, 1-click rollback, and ADR-025 scoped MCP Consent Sheet.\n");
    const rfc = await apiRequest("/v1/files", {
      method: "POST",
      body: {
        driveId,
        parentId,
        name: "quantdrive-rfc.md",
        mimeType: "text/markdown",
        contentBase64: bytesToBase64(v1Bytes),
      },
    });
    await apiRequest(`/v1/files/${encodeURIComponent(rfc.node.id)}/content`, {
      method: "PUT",
      body: {
        mimeType: "text/markdown",
        contentBase64: bytesToBase64(v2Bytes),
      },
    });

    const csvBytes = new TextEncoder().encode("region,blobs,bytes\nin-west,142,4829102\neu-central,88,2190440\n");
    await apiRequest("/v1/files", {
      method: "POST",
      body: {
        driveId,
        parentId,
        name: "q4-storage-ledger.csv",
        mimeType: "text/csv",
        contentBase64: bytesToBase64(csvBytes),
      },
    });

    const pdfBytes = new TextEncoder().encode("%PDF-1.7 QuantDrive Signed Contract Sample");
    await apiRequest("/v1/files", {
      method: "POST",
      body: {
        driveId,
        parentId,
        name: "enterprise-sla.pdf",
        mimeType: "application/pdf",
        contentBase64: bytesToBase64(pdfBytes),
      },
    });

    showToast("Sample workspace created with multi-version history");
    await refreshAll();
    await selectNode(rfc.node.id, { openInspectorOnMobile: false });
  } catch (err) {
    showToast(`Could not seed workspace: ${err.message}`, "error");
  }
}

function bytesToBase64(uint8) {
  let binary = "";
  for (let i = 0; i < uint8.length; i += 1) {
    binary += String.fromCharCode(uint8[i]);
  }
  return btoa(binary);
}

// --- Share Link Modal (/v1/shares) ---

async function openShareModal(node) {
  if (!node) return;
  state.shareModalNode = node;
  state.lastCreatedToken = null;
  state.lastCreatedPassword = "";
  document.getElementById("share-modal-filename").textContent = `${node.name} (${node.kind})`;
  document.getElementById("share-created-box").hidden = true;
  document.getElementById("share-verify-output").hidden = true;
  document.getElementById("share-password").value = "";
  document.getElementById("share-allow-download").checked = true;
  openModal("share-modal");
  await loadShareLinksForNode(node.id);
}

async function loadShareLinksForNode(nodeId) {
  try {
    const res = await apiRequest(`/v1/shares?nodeId=${encodeURIComponent(nodeId)}`);
    state.shareLinks = res.shares || [];
  } catch (err) {
    state.shareLinks = [];
    showToast(err.message, "error");
  }
  renderShareLinks();
}

async function handleCreateShareLink(event) {
  event.preventDefault();
  if (!state.shareModalNode) return;
  const role = document.getElementById("share-role").value;
  const expiresInSeconds = Number(document.getElementById("share-expiry").value || 86400);
  const allowDownload = document.getElementById("share-allow-download").checked;
  const password = document.getElementById("share-password").value.trim();

  try {
    const created = await apiRequest("/v1/shares", {
      method: "POST",
      body: {
        nodeId: state.shareModalNode.id,
        role,
        expiresInSeconds,
        allowDownload,
        ...(password ? { password } : {}),
      },
    });
    state.lastCreatedToken = created.token;
    state.lastCreatedPassword = password;
    const shareUrl = `${window.location.origin}/v1/shares/resolve/${encodeURIComponent(created.token)}`;
    document.getElementById("share-created-url").value = shareUrl;
    document.getElementById("share-created-box").hidden = false;
    document.getElementById("share-verify-output").hidden = true;
    showToast("Created expiring share link");
    await loadShareLinksForNode(state.shareModalNode.id);
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleRevokeShareLink(shareId) {
  try {
    await apiRequest(`/v1/shares/${encodeURIComponent(shareId)}/revoke`, { method: "POST" });
    showToast("Share link revoked immediately");
    if (state.shareModalNode) {
      await loadShareLinksForNode(state.shareModalNode.id);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function handleVerifyShareLink() {
  if (!state.lastCreatedToken) return;
  const output = document.getElementById("share-verify-output");
  output.hidden = false;
  try {
    const headers = state.lastCreatedPassword ? { "x-share-password": state.lastCreatedPassword } : {};
    const res = await fetch(`/v1/shares/resolve/${encodeURIComponent(state.lastCreatedToken)}`, { headers });
    const data = await res.json();
    if (!res.ok) {
      output.textContent = `Resolved HTTP ${res.status} (${data.code || "ERROR"}): ${data.message || "Unavailable"}`;
      return;
    }
    output.textContent = `Verified HTTP 200: "${data.node.name}" · role=${data.share.role} · allowDownload=${data.share.allowDownload}`;
  } catch (err) {
    output.textContent = `Verification error: ${err.message}`;
  }
}

// --- Quanti AI Scoped Side Drawer (/mcp) & ADR-025 Consent Sheet ---

function openQuantiDrawer(prefill = "") {
  const drawer = document.getElementById("quanti-drawer");
  drawer.hidden = false;
  renderQuantiMeta();
  if (state.quantiMessages.length === 0) {
    appendQuantiMessage({
      role: "assistant",
      text: `Ready on ${state.actor.orgName} as @${state.actor.userId}. Read tools run immediately; write and destructive MCP tools trigger the fail-closed ADR-025 Consent Sheet.`,
    });
  }
  const input = document.getElementById("quanti-input");
  if (prefill) input.value = prefill;
  input.focus();
}

function closeQuantiDrawer() {
  document.getElementById("quanti-drawer").hidden = true;
}

function appendQuantiMessage(msg) {
  state.quantiMessages.push(msg);
  renderQuantiMessages();
}

async function invokeMcpTool(toolName, args, { consent = null } = {}) {
  const toolMeta = state.mcpTools.find((t) => t.name === toolName);
  if (toolMeta?.requiresConsent && !consent) {
    const targetId = String(args?.nodeId || args?.shareId || args?.driveId || "");
    const sheet = {
      adr: "ADR-025",
      tool: toolMeta.name,
      accessLevel: toolMeta.accessLevel,
      requiredScope: toolMeta.requiredScope,
      targetId: targetId || null,
      tenantId: state.actor.tenantId,
      actorId: state.actor.userId,
    };
    appendQuantiMessage({
      role: "assistant",
      text: `Paused "${toolName}" — awaiting explicit ADR-025 Consent Sheet approval.`,
      trace: {
        tool: toolName,
        accessLevel: toolMeta.accessLevel || "write",
        durationMs: 1,
        status: "CONSENT_GATE",
      },
    });
    openConsentSheet(sheet, args);
    return null;
  }

  const started = performance.now();
  const finalArgs = consent ? { ...args, consent } : { ...args };
  try {
    const res = await apiRequest("/mcp", {
      method: "POST",
      body: {
        jsonrpc: "2.0",
        id: Date.now(),
        method: "tools/call",
        params: { name: toolName, arguments: finalArgs },
      },
    });
    const elapsedMs = Math.max(1, Math.round(performance.now() - started));
    const result = res.result;

    let summary = "Completed.";
    if (toolName === "drive.files.list") {
      summary = `Found ${(result.nodes || []).length} accessible node(s) in ${result.tenantId}.`;
    } else if (toolName === "drive.versions.list") {
      summary = `Retrieved ${(result.versions || []).length} immutable version(s).`;
    } else if (toolName === "drive.folder.create") {
      summary = `Created folder "${result.folder?.name}" via approved ADR-025 consent.`;
    } else if (toolName === "drive.share.create") {
      summary = `Created expiring share link (${result.share?.role}) — token: ${result.token}`;
    } else if (toolName === "drive.file.trash") {
      summary = `Moved "${result.node?.name}" to Trash.`;
    }

    appendQuantiMessage({
      role: "assistant",
      text: summary,
      trace: {
        tool: toolName,
        accessLevel: toolMeta?.accessLevel || "read",
        durationMs: elapsedMs,
        status: "200 OK",
      },
    });

    if (["drive.folder.create", "drive.file.trash", "drive.file.delete", "drive.version.restore"].includes(toolName)) {
      await refreshAll();
    }
    return result;
  } catch (err) {
    const elapsedMs = Math.max(1, Math.round(performance.now() - started));
    if (err.code === "CONSENT_REQUIRED" && err.details?.consentSheet) {
      appendQuantiMessage({
        role: "assistant",
        text: `Paused "${toolName}" — awaiting explicit ADR-025 Consent Sheet approval.`,
        trace: {
          tool: toolName,
          accessLevel: err.details.consentSheet.accessLevel || "write",
          durationMs: elapsedMs,
          status: "403 CONSENT_REQUIRED",
        },
      });
      openConsentSheet(err.details.consentSheet, args);
      return null;
    }

    appendQuantiMessage({
      role: "assistant",
      text: `Blocked (${err.code || err.status}): ${err.message}`,
      trace: {
        tool: toolName,
        accessLevel: "error",
        durationMs: elapsedMs,
        status: `${err.status || "ERR"} ${err.code || ""}`,
      },
    });
    return null;
  }
}

function openConsentSheet(sheet, args) {
  state.pendingConsent = { sheet, args, expiresAtMs: Date.now() + CONSENT_TTL_SECONDS * 1000 };
  const banner = document.getElementById("consent-risk-banner");
  const isDestructive = sheet.accessLevel === "destructive";
  banner.className = `consent-risk-banner ${isDestructive ? "risk-destructive" : "risk-write"}`;
  document.getElementById("consent-risk-icon").innerHTML = svgIcon(isDestructive ? "warning" : "shield", 16);
  document.getElementById("consent-risk-badge").textContent = isDestructive
    ? "DESTRUCTIVE ACTION · ADR-025 CONSENT REQUIRED"
    : "WRITE ACTION · ADR-025 CONSENT REQUIRED";

  document.getElementById("consent-title").textContent = `Approve ${sheet.tool}?`;
  document.getElementById("consent-summary").textContent = isDestructive
    ? `Quanti AI requested a destructive operation (${sheet.tool}). This will never execute without your explicit single-use approval.`
    : `Quanti AI requested a write operation (${sheet.tool}) under your delegated QuantID scope.`;

  document.getElementById("consent-agent").textContent = `Quanti AI (${state.quantiTier.toUpperCase()})`;
  document.getElementById("consent-actor").textContent = `@${sheet.actorId} · ${sheet.tenantId}`;
  document.getElementById("consent-scope").textContent = sheet.requiredScope;
  document.getElementById("consent-target").textContent = sheet.targetId || state.activeDriveId || "workspace";
  document.getElementById("consent-args-pre").textContent = JSON.stringify(args, null, 2);

  const updateTimer = () => {
    if (!state.pendingConsent) return;
    const remSec = Math.max(0, Math.ceil((state.pendingConsent.expiresAtMs - Date.now()) / 1000));
    document.getElementById("consent-ttl").textContent = formatCountdown(remSec);
    if (remSec <= 0) {
      denyConsentSheet("Approval window expired (fail-closed).");
    }
  };
  if (state.consentTimerId) clearInterval(state.consentTimerId);
  updateTimer();
  state.consentTimerId = window.setInterval(updateTimer, 1000);

  openModal("consent-modal");
}

function closeConsentSheet() {
  if (state.consentTimerId) {
    clearInterval(state.consentTimerId);
    state.consentTimerId = null;
  }
  state.pendingConsent = null;
  closeModal("consent-modal");
}

function denyConsentSheet(reason = "Denied by user via Consent Sheet (fail-closed).") {
  const pending = state.pendingConsent;
  closeConsentSheet();
  if (pending) {
    appendQuantiMessage({
      role: "assistant",
      text: `${pending.sheet.tool}: ${reason}`,
    });
  }
}

async function approveConsentSheet() {
  const pending = state.pendingConsent;
  if (!pending) return;
  if (Date.now() >= pending.expiresAtMs) {
    denyConsentSheet("Approval window expired (fail-closed).");
    return;
  }
  const { sheet, args } = pending;
  closeConsentSheet();
  const consent = {
    approved: true,
    consentId: `cns_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    scope: sheet.requiredScope,
    targetId: sheet.targetId || undefined,
    actorId: sheet.actorId,
  };
  await invokeMcpTool(sheet.tool, args, { consent });
}

async function handleQuantiCommand(cmd, customText = "") {
  const parentId = state.folderStack.length > 0 ? state.folderStack[state.folderStack.length - 1].id : null;
  const activeNode = !state.quantiContextDetached ? state.selectedNode : null;

  if (cmd === "list") {
    appendQuantiMessage({ role: "user", text: "List accessible files via /mcp" });
    await invokeMcpTool("drive.files.list", { driveId: state.activeDriveId || undefined });
  } else if (cmd === "versions") {
    if (!activeNode || activeNode.kind !== "file") {
      appendQuantiMessage({ role: "assistant", text: "Select a file first to inspect its immutable version history." });
      return;
    }
    appendQuantiMessage({ role: "user", text: `Inspect versions for ${activeNode.name}` });
    await invokeMcpTool("drive.versions.list", { nodeId: activeNode.id });
  } else if (cmd === "mkdir") {
    const folderName = customText || `AI-Notes-${new Date().toISOString().slice(11, 16).replace(":", "")}`;
    appendQuantiMessage({ role: "user", text: `Create folder "${folderName}"` });
    await invokeMcpTool("drive.folder.create", {
      driveId: state.activeDriveId,
      parentId,
      name: folderName,
    });
  } else if (cmd === "share") {
    if (!activeNode) {
      appendQuantiMessage({ role: "assistant", text: "Select a file or folder first to create a scoped share link." });
      return;
    }
    appendQuantiMessage({ role: "user", text: `Create 24h share link for ${activeNode.name}` });
    await invokeMcpTool("drive.share.create", {
      nodeId: activeNode.id,
      role: "viewer",
      expiresInSeconds: 86400,
      allowDownload: true,
    });
  } else if (cmd === "trash") {
    if (!activeNode) {
      appendQuantiMessage({ role: "assistant", text: "Select a file or folder first before requesting trash." });
      return;
    }
    appendQuantiMessage({ role: "user", text: `Move "${activeNode.name}" to Trash` });
    await invokeMcpTool("drive.file.trash", { nodeId: activeNode.id });
  }
}

async function handleQuantiSubmit(event) {
  event.preventDefault();
  const input = document.getElementById("quanti-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";

  const mkdirMatch = /^(?:mkdir|create folder)\s+(.+)$/i.exec(text);
  if (mkdirMatch) {
    await handleQuantiCommand("mkdir", mkdirMatch[1].trim());
    return;
  }
  if (/^versions?/i.test(text)) {
    await handleQuantiCommand("versions");
    return;
  }
  if (/^share/i.test(text)) {
    await handleQuantiCommand("share");
    return;
  }
  if (/^trash/i.test(text)) {
    await handleQuantiCommand("trash");
    return;
  }
  appendQuantiMessage({ role: "user", text });
  await invokeMcpTool("drive.files.list", { q: text });
}

// --- Cmd+K Command Palette ---

function openCmdK() {
  const input = document.getElementById("cmdk-input");
  input.value = state.searchQuery || "";
  state.cmdkActiveIdx = 0;
  openModal("cmdk-modal");
  updateCmdKResults("");
  window.setTimeout(() => input.focus(), 10);
}

async function updateCmdKResults(rawQuery) {
  const query = rawQuery.trim();
  const qLower = query.toLowerCase();
  const commands = [
    { group: "Commands", id: "cmd:upload", title: "Upload file (resumable SHA-256)", sub: "Action", icon: "download", run: () => document.getElementById("file-upload-input").click() },
    { group: "Commands", id: "cmd:folder", title: "New folder", sub: "Action", icon: "folder", run: () => openPromptModal("folder") },
    { group: "Commands", id: "cmd:view", title: `Switch to ${state.viewMode === "list" ? "Grid" : "List"} view`, sub: "View", icon: "command", run: () => setViewMode(state.viewMode === "list" ? "grid" : "list") },
    { group: "Commands", id: "cmd:theme", title: "Toggle Light / Obsidian Dark theme", sub: "Appearance", icon: "sparkle", run: toggleTheme },
    { group: "Commands", id: "cmd:quanti", title: "Open Quanti AI Scoped Drawer", sub: "Cmd+J", icon: "sparkle", run: () => openQuantiDrawer(query) },
    { group: "Navigation", id: "nav:my-drive", title: "Go to My Drive", sub: "Section", icon: "folder", run: () => switchNav("my-drive") },
    { group: "Navigation", id: "nav:shared", title: "Go to Shared with me", sub: "Section", icon: "share", run: () => switchNav("shared") },
    { group: "Navigation", id: "nav:recent", title: "Go to Recent files", sub: "Section", icon: "history", run: () => switchNav("recent") },
    { group: "Navigation", id: "nav:trash", title: "Go to Trash", sub: "Section", icon: "trash", run: () => switchNav("trash") },
  ].filter((c) => !qLower || c.title.toLowerCase().includes(qLower) || c.sub.toLowerCase().includes(qLower));

  let fileEntries = [];
  try {
    const endpoint = query ? `/v1/files?q=${encodeURIComponent(query)}` : "/v1/files";
    const res = await apiRequest(endpoint);
    fileEntries = (res.nodes || []).slice(0, 8).map((node) => ({
      group: "Files & Folders",
      id: `node:${node.id}`,
      title: node.name,
      sub: node.kind === "folder" ? "Folder" : `v${node.currentVersionNum} · ${formatBytes(node.sizeBytes)}`,
      icon: classifyNodeVisual(node).icon,
      run: async () => {
        if (node.kind === "folder") {
          state.nav = "my-drive";
          state.activeDriveId = node.driveId;
          state.folderStack = [{ id: node.id, name: node.name }];
          updateNavActiveClass();
          await loadNodes();
        } else {
          await selectNode(node.id);
        }
      },
    }));
  } catch {
    fileEntries = [];
  }

  state.cmdkEntries = [...fileEntries, ...commands];
  state.cmdkActiveIdx = Math.min(state.cmdkActiveIdx, Math.max(0, state.cmdkEntries.length - 1));
  document.getElementById("cmdk-ask-quanti-label").textContent = query
    ? `Ask Quanti AI about "${query}"`
    : "Ask Quanti AI in this workspace";
  renderCmdKResults();
}

function renderCmdKResults() {
  const container = document.getElementById("cmdk-results");
  if (state.cmdkEntries.length === 0) {
    container.innerHTML = `<div class="cmdk-group-label">No matching files or commands</div>`;
    return;
  }
  let html = "";
  let currentGroup = "";
  state.cmdkEntries.forEach((entry, idx) => {
    if (entry.group !== currentGroup) {
      currentGroup = entry.group;
      html += `<div class="cmdk-group-label">${escapeHtml(currentGroup)}</div>`;
    }
    html += `
      <button type="button" class="cmdk-item ${idx === state.cmdkActiveIdx ? "active" : ""}" role="option" aria-selected="${idx === state.cmdkActiveIdx}" data-cmdk-idx="${idx}">
        <span class="cmdk-item-left">
          ${svgIcon(entry.icon, 16)}
          <span>${escapeHtml(entry.title)}</span>
        </span>
        <span class="cmdk-item-sub tabular">${escapeHtml(entry.sub)}</span>
      </button>
    `;
  });
  container.innerHTML = html;
}

// --- Reusable Prompt Modal (Folder / Rename / Space) ---

function openPromptModal(mode, targetNode = null) {
  state.promptContext = { mode, targetNode };
  const titleEl = document.getElementById("prompt-modal-title");
  const labelEl = document.getElementById("prompt-modal-label");
  const inputEl = document.getElementById("prompt-modal-input");
  const kindRow = document.getElementById("prompt-modal-kind-row");
  const submitEl = document.getElementById("prompt-modal-submit");

  kindRow.hidden = mode !== "space";
  if (mode === "folder") {
    titleEl.textContent = "Create New Folder";
    labelEl.textContent = "Folder name";
    inputEl.value = "";
    inputEl.placeholder = "e.g. Q4 Specifications";
    submitEl.textContent = "Create folder";
  } else if (mode === "rename") {
    titleEl.textContent = "Rename Item";
    labelEl.textContent = "New name";
    inputEl.value = targetNode?.name || "";
    inputEl.placeholder = "Enter name";
    submitEl.textContent = "Save name";
  } else if (mode === "space") {
    titleEl.textContent = "Create Drive or Space";
    labelEl.textContent = "Drive name";
    inputEl.value = "";
    inputEl.placeholder = "e.g. Engineering Space";
    submitEl.textContent = "Create drive";
  }

  openModal("prompt-modal");
  window.setTimeout(() => {
    inputEl.focus();
    inputEl.select();
  }, 10);
}

async function handlePromptSubmit(event) {
  event.preventDefault();
  const ctx = state.promptContext;
  if (!ctx) return;
  const value = document.getElementById("prompt-modal-input").value.trim();
  if (!value) return;

  try {
    if (ctx.mode === "folder") {
      if (!state.activeDriveId) await loadDrives();
      const parentId = state.folderStack.length > 0 ? state.folderStack[state.folderStack.length - 1].id : null;
      await apiRequest("/v1/files", {
        method: "POST",
        body: { kind: "folder", driveId: state.activeDriveId, parentId, name: value },
      });
      showToast(`Created folder "${value}"`);
      closeModal("prompt-modal");
      await refreshAll();
    } else if (ctx.mode === "rename" && ctx.targetNode) {
      await apiRequest(`/v1/files/${encodeURIComponent(ctx.targetNode.id)}`, {
        method: "PATCH",
        body: { name: value },
      });
      showToast(`Renamed to "${value}"`);
      closeModal("prompt-modal");
      await refreshAll();
    } else if (ctx.mode === "space") {
      const kind = document.getElementById("prompt-modal-kind").value;
      const created = await apiRequest("/v1/drives", {
        method: "POST",
        body: { name: value, kind },
      });
      state.activeDriveId = created.drive.id;
      state.nav = "my-drive";
      state.folderStack = [];
      updateNavActiveClass();
      showToast(`Created ${kind} drive "${value}"`);
      closeModal("prompt-modal");
      await refreshAll();
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

// --- Rendering ---

function renderActorHeader() {
  document.getElementById("org-avatar").textContent = state.actor.initials;
  document.getElementById("org-user-label").textContent = state.actor.userId;
  document.getElementById("org-tenant-label").textContent = state.actor.orgName;
}

function renderOrgSwitcher() {
  const list = document.getElementById("switcher-orgs-list");
  list.innerHTML = IDENTITIES.map((ident) => {
    const active = ident.id === state.actor.id;
    return `
      <button type="button" class="switcher-org-row ${active ? "active" : ""}" data-switch-identity="${escapeHtml(ident.id)}">
        <span class="switcher-org-left">
          <span class="avatar-chip">${escapeHtml(ident.initials)}</span>
          <span>
            <span class="switcher-org-title">${escapeHtml(ident.displayName)} · ${escapeHtml(ident.orgName)}</span>
            <div class="switcher-org-sub mono">${escapeHtml(ident.handle)} · ${escapeHtml(ident.tenantId)}</div>
          </span>
        </span>
        <span class="role-chip ${active ? "role-owner" : "role-viewer"}">${escapeHtml(ident.roleLabel)}</span>
      </button>
    `;
  }).join("");

  const appsGrid = document.getElementById("switcher-apps-grid");
  appsGrid.innerHTML = ECOSYSTEM_APPS.map(
    (app) => `
      <div class="app-tile ${app.current ? "current" : ""}">
        ${svgIcon(app.icon, 20)}
        <span>${escapeHtml(app.name)}</span>
      </div>
    `,
  ).join("");
}

function renderDrivesAndQuota() {
  const list = document.getElementById("drives-list");
  if (state.drives.length === 0) {
    list.innerHTML = `<div class="muted-note">No drives in this tenant</div>`;
  } else {
    list.innerHTML = state.drives
      .map(
        (d) => `
        <button type="button" class="drive-item ${d.id === state.activeDriveId && state.nav === "my-drive" ? "active" : ""}" data-drive-id="${escapeHtml(d.id)}">
          <span class="drive-item-left">
            ${svgIcon("drive", 15)}
            <span class="drive-item-name">${escapeHtml(d.name)}</span>
          </span>
          <span class="kind-pill">${escapeHtml(d.kind)}</span>
        </button>
      `,
      )
      .join("");
  }

  const totalUsed = state.drives.reduce((acc, d) => acc + (Number(d.usedBytes) || 0), 0);
  const totalQuota = state.drives.reduce((acc, d) => acc + (Number(d.quotaBytes) || 0), 0) || 10 * 1024 * 1024 * 1024;
  const pct = totalQuota > 0 ? Math.min(100, (totalUsed / totalQuota) * 100) : 0;
  const displayPct = pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;

  document.getElementById("quota-summary").textContent = `${formatBytes(totalUsed)} of ${formatBytes(totalQuota)}`;
  document.getElementById("quota-percent").textContent = displayPct;
  const fill = document.getElementById("quota-bar-fill");
  fill.style.width = `${Math.max(pct, totalUsed > 0 ? 2 : 0)}%`;
  document.getElementById("quota-progressbar").setAttribute("aria-valuenow", String(Math.round(pct)));
}

function renderBreadcrumbs() {
  const nav = document.getElementById("breadcrumbs");
  if (state.searchQuery.trim()) {
    nav.innerHTML = `<button type="button" class="crumb-btn current">Search Results</button>`;
    return;
  }
  const sectionTitles = {
    "my-drive": state.drives.find((d) => d.id === state.activeDriveId)?.name || "My Drive",
    shared: "Shared with me",
    recent: "Recent",
    trash: "Trash",
  };

  if (state.nav !== "my-drive") {
    nav.innerHTML = `<button type="button" class="crumb-btn current">${escapeHtml(sectionTitles[state.nav])}</button>`;
    return;
  }

  let html = `<button type="button" class="crumb-btn ${state.folderStack.length === 0 ? "current" : ""}" data-crumb-depth="-1">${escapeHtml(sectionTitles["my-drive"])}</button>`;
  state.folderStack.forEach((folder, idx) => {
    const isLast = idx === state.folderStack.length - 1;
    html += `<span class="crumb-sep">${svgIcon("chevron-right", 14)}</span>`;
    html += `<button type="button" class="crumb-btn ${isLast ? "current" : ""}" data-crumb-depth="${idx}">${escapeHtml(folder.name)}</button>`;
  });
  nav.innerHTML = html;
}

function renderSearchBanner() {
  const banner = document.getElementById("search-banner");
  if (!state.searchQuery.trim()) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  document.getElementById("search-banner-text").textContent = `Showing ${state.nodes.length} result(s) matching "${state.searchQuery.trim()}"`;
}

function renderQuickAccess() {
  const section = document.getElementById("quick-access-section");
  const grid = document.getElementById("quick-access-grid");
  if (state.hideQuickAccess || state.recentFiles.length === 0) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  grid.innerHTML = state.recentFiles
    .map((file) => {
      const vis = classifyNodeVisual(file);
      return `
        <button type="button" class="quick-card" data-select-node="${escapeHtml(file.id)}">
          <span class="ftype-icon ${vis.cls}">${svgIcon(vis.icon, 16)}</span>
          <span class="quick-card-info">
            <div class="quick-card-name">${escapeHtml(file.name)}</div>
            <div class="quick-card-meta tabular">v${file.currentVersionNum} · ${escapeHtml(formatBytes(file.sizeBytes))}</div>
          </span>
        </button>
      `;
    })
    .join("");
}

function renderFiles() {
  const container = document.getElementById("files-container");
  const emptyState = document.getElementById("empty-state");
  const sampleBtn = document.getElementById("empty-sample-btn");
  const uploadBtn = document.getElementById("empty-upload-btn");

  if (state.nodes.length === 0) {
    container.innerHTML = "";
    emptyState.hidden = false;
    if (state.nav === "trash") {
      document.getElementById("empty-title").textContent = "Trash is empty";
      document.getElementById("empty-subtitle").textContent = "Items moved to Trash appear here until permanently purged.";
      uploadBtn.hidden = true;
      sampleBtn.hidden = true;
    } else if (state.nav === "shared") {
      document.getElementById("empty-title").textContent = "Nothing shared with you yet";
      document.getElementById("empty-subtitle").textContent = "Grant an ACL role on any file or folder from Alice's account, then switch to Bob via QuantID Switcher.";
      uploadBtn.hidden = true;
      sampleBtn.hidden = true;
    } else if (state.searchQuery.trim()) {
      document.getElementById("empty-title").textContent = "No matching files";
      document.getElementById("empty-subtitle").textContent = `No accessible items matched "${state.searchQuery.trim()}" in ${state.actor.orgName}.`;
      uploadBtn.hidden = true;
      sampleBtn.hidden = true;
    } else {
      document.getElementById("empty-title").textContent = "This folder is empty";
      document.getElementById("empty-subtitle").textContent = "Upload files with SHA-256 verification, create a folder, or load a sample multi-version workspace.";
      uploadBtn.hidden = false;
      sampleBtn.hidden = state.nav !== "my-drive";
    }
    return;
  }

  emptyState.hidden = true;

  if (state.viewMode === "grid") {
    container.innerHTML = `
      <div class="file-grid">
        ${state.nodes
          .map((node) => {
            const vis = classifyNodeVisual(node);
            const selected = node.id === state.selectedNodeId;
            return `
              <article class="file-card ${selected ? "selected" : ""}" data-node-id="${escapeHtml(node.id)}" data-node-kind="${escapeHtml(node.kind)}" tabindex="0">
                <div class="file-card-preview">
                  <span class="ftype-icon ${vis.cls}">${svgIcon(vis.icon, 22)}</span>
                  ${node.kind === "file" ? `<span class="ver-pill file-card-ver tabular">v${node.currentVersionNum}</span>` : ""}
                </div>
                <div class="file-card-body">
                  <div class="file-card-title" title="${escapeHtml(node.name)}">${escapeHtml(node.name)}</div>
                  <div class="file-card-footer">
                    <span class="tabular">${node.kind === "folder" ? "Folder" : escapeHtml(formatBytes(node.sizeBytes))}</span>
                    <div class="row-actions">
                      ${
                        !node.trashedAt
                          ? `<button type="button" class="icon-btn-sm" data-row-action="share" data-node-id="${escapeHtml(node.id)}" title="Share link" aria-label="Share ${escapeHtml(node.name)}">${svgIcon("share", 14)}</button>`
                          : ""
                      }
                      <button type="button" class="icon-btn-sm" data-row-action="inspect" data-node-id="${escapeHtml(node.id)}" title="Inspect & Versions" aria-label="Inspect ${escapeHtml(node.name)}">${svgIcon("history", 14)}</button>
                    </div>
                  </div>
                </div>
              </article>
            `;
          })
          .join("")}
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="file-table-wrap">
      <table class="file-table">
        <thead>
          <tr>
            <th class="col-name">Name</th>
            <th class="col-role">Access</th>
            <th class="col-modified">Modified</th>
            <th class="col-size">Size</th>
            <th class="col-actions">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${state.nodes
            .map((node) => {
              const vis = classifyNodeVisual(node);
              const selected = node.id === state.selectedNodeId;
              const role = node.effectiveRole || "owner";
              return `
                <tr class="file-row ${selected ? "selected" : ""}" data-node-id="${escapeHtml(node.id)}" data-node-kind="${escapeHtml(node.kind)}" tabindex="0">
                  <td>
                    <div class="file-name-cell">
                      <span class="ftype-icon ${vis.cls}">${svgIcon(vis.icon, 16)}</span>
                      <div class="file-name-stack">
                        <span class="file-name-text" title="${escapeHtml(node.name)}">${escapeHtml(node.name)}</span>
                        <span class="file-mobile-meta tabular">${node.kind === "file" ? `v${node.currentVersionNum} · ${escapeHtml(formatBytes(node.sizeBytes))}` : "Folder"} · ${escapeHtml(role)}</span>
                      </div>
                      ${node.kind === "file" ? `<span class="ver-pill tabular">v${node.currentVersionNum}</span>` : ""}
                    </div>
                  </td>
                  <td class="cell-role"><span class="role-chip role-${escapeHtml(role)}">${escapeHtml(role)}</span></td>
                  <td class="cell-modified tabular">${escapeHtml(formatDate(node.updatedAt))}</td>
                  <td class="cell-size tabular">${node.kind === "folder" ? "--" : escapeHtml(formatBytes(node.sizeBytes))}</td>
                  <td>
                    <div class="row-actions">
                      ${
                        !node.trashedAt
                          ? `<button type="button" class="icon-btn-sm" data-row-action="share" data-node-id="${escapeHtml(node.id)}" title="Share link" aria-label="Share ${escapeHtml(node.name)}">${svgIcon("share", 15)}</button>`
                          : ""
                      }
                      ${
                        node.kind === "file" && !node.trashedAt
                          ? `<button type="button" class="icon-btn-sm" data-row-action="download" data-node-id="${escapeHtml(node.id)}" title="Download" aria-label="Download ${escapeHtml(node.name)}">${svgIcon("download", 15)}</button>`
                          : ""
                      }
                      <button type="button" class="icon-btn-sm" data-row-action="inspect" data-node-id="${escapeHtml(node.id)}" title="Version history & details" aria-label="Inspect ${escapeHtml(node.name)}">${svgIcon("history", 15)}</button>
                      <button type="button" class="icon-btn-sm danger-icon" data-row-action="${node.trashedAt ? "purge" : "trash"}" data-node-id="${escapeHtml(node.id)}" title="${node.trashedAt ? "Delete permanently" : "Move to Trash"}" aria-label="${node.trashedAt ? "Delete permanently" : "Trash"} ${escapeHtml(node.name)}">${svgIcon("trash", 15)}</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

function renderInspector() {
  const emptyEl = document.getElementById("inspector-empty");
  const contentEl = document.getElementById("inspector-content");
  const node = state.selectedNode;

  if (!node) {
    document.getElementById("inspector-icon").innerHTML = "";
    document.getElementById("inspector-title").textContent = "Details & Versions";
    document.getElementById("inspector-subtitle").textContent = "Select a file or folder";
    emptyEl.hidden = false;
    contentEl.hidden = true;
    return;
  }

  emptyEl.hidden = true;
  contentEl.hidden = false;

  const vis = classifyNodeVisual(node);
  document.getElementById("inspector-icon").innerHTML = `<span class="ftype-icon ${vis.cls}">${svgIcon(vis.icon, 16)}</span>`;
  document.getElementById("inspector-title").textContent = node.name;
  document.getElementById("inspector-subtitle").textContent = `${node.mimeType || vis.label} · ${node.effectiveRole || "owner"}`;

  document.getElementById("insp-download-btn").hidden = node.kind !== "file";
  document.getElementById("insp-new-version-btn").hidden = node.kind !== "file" || Boolean(node.trashedAt);
  document.getElementById("insp-share-btn").hidden = Boolean(node.trashedAt);
  document.getElementById("insp-rename-btn").hidden = Boolean(node.trashedAt);

  const sha = node.currentVersion?.blobSha256 || "--";
  const scan = node.currentVersion?.scanStatus || (node.kind === "folder" ? "n/a" : "clean");
  document.getElementById("insp-meta-grid").innerHTML = `
    <div>
      <dt>Current Version</dt>
      <dd class="tabular mono">${node.kind === "file" ? `v${node.currentVersionNum}` : "Folder"}</dd>
    </div>
    <div>
      <dt>Size</dt>
      <dd class="tabular">${node.kind === "file" ? escapeHtml(formatBytes(node.sizeBytes)) : "--"}</dd>
    </div>
    <div>
      <dt>Integrity Scan</dt>
      <dd><span class="status-chip status-success">${svgIcon("shield", 12)}<span>${escapeHtml(scan)}</span></span></dd>
    </div>
    <div>
      <dt>Updated</dt>
      <dd class="tabular">${escapeHtml(formatDate(node.updatedAt))}</dd>
    </div>
    <div class="meta-full">
      <dt>SHA-256 Digest</dt>
      <dd class="mono" title="${escapeHtml(sha)}">${escapeHtml(sha === "--" ? "--" : `${sha.slice(0, 28)}...`)}</dd>
    </div>
  `;

  // Immutable Version History Timeline
  const versionsCount = document.getElementById("versions-count");
  const timeline = document.getElementById("versions-timeline");
  if (node.kind !== "file") {
    versionsCount.textContent = "0";
    timeline.innerHTML = `<div class="muted-note">Folders track ACLs and child nodes; files maintain immutable SHA-256 version timelines.</div>`;
  } else {
    versionsCount.textContent = String(state.selectedVersions.length);
    const idToNum = new Map(state.selectedVersions.map((v) => [v.id, v.versionNum]));
    timeline.innerHTML = state.selectedVersions
      .map((v) => {
        const isCurrent = v.versionNum === node.currentVersionNum;
        const restoredNum = v.restoredFromVersionId ? idToNum.get(v.restoredFromVersionId) : null;
        return `
          <div class="version-card ${isCurrent ? "is-current" : ""}">
            <div class="version-card-top">
              <div class="version-badges">
                <span class="ver-pill tabular">v${v.versionNum}</span>
                ${isCurrent ? `<span class="status-chip status-info">Current head</span>` : ""}
                ${restoredNum ? `<span class="status-chip status-warning">Restored from v${restoredNum}</span>` : ""}
              </div>
              <span class="tabular">${escapeHtml(formatBytes(v.sizeBytes))}</span>
            </div>
            <div class="version-meta">
              <span>by @${escapeHtml(v.createdBy)}</span>
              <span class="tabular">${escapeHtml(formatDate(v.createdAt))}</span>
            </div>
            <div class="version-hash mono" title="${escapeHtml(v.blobSha256)}">sha256: ${escapeHtml(v.blobSha256.slice(0, 24))}...</div>
            <div class="version-actions">
              ${
                !isCurrent && !node.trashedAt
                  ? `<button type="button" class="btn btn-primary btn-xs" data-restore-version="${v.versionNum}">${svgIcon("rotate", 13)}<span>1-Click Rollback</span></button>`
                  : ""
              }
              <button type="button" class="btn btn-secondary btn-xs" data-download-version="${v.versionNum}">${svgIcon("download", 13)}<span>Download v${v.versionNum}</span></button>
            </div>
          </div>
        `;
      })
      .join("");
  }

  // ACL List
  const aclList = document.getElementById("acl-list");
  if (state.selectedAcl.length === 0) {
    aclList.innerHTML = `<div class="muted-note">No explicit ACL overrides on this node (drive owner has full access).</div>`;
  } else {
    aclList.innerHTML = state.selectedAcl
      .map(
        (entry) => `
        <div class="acl-item">
          <div>
            <div class="acl-principal">${escapeHtml(entry.principalType)}: ${escapeHtml(entry.principalId)}</div>
            <div class="acl-sub">Role: ${escapeHtml(entry.role)}${entry.expiresAt ? ` · expires ${escapeHtml(formatDate(entry.expiresAt))}` : ""}</div>
          </div>
          <button type="button" class="btn btn-danger btn-xs" data-revoke-acl-type="${escapeHtml(entry.principalType)}" data-revoke-acl-id="${escapeHtml(entry.principalId)}">Revoke</button>
        </div>
      `,
      )
      .join("");
  }
}

function renderUploadDrawer() {
  const drawer = document.getElementById("upload-drawer");
  const list = document.getElementById("upload-drawer-list");
  if (state.uploads.length === 0) {
    drawer.hidden = true;
    return;
  }
  const activeCount = state.uploads.filter((u) => ["hashing", "initiating", "uploading", "committing"].includes(u.status)).length;
  document.getElementById("upload-drawer-title").textContent =
    activeCount > 0 ? `Uploading ${activeCount} file(s)...` : `Uploads (${state.uploads.length})`;

  list.innerHTML = state.uploads
    .map((u) => {
      const pct = u.status === "completed" ? 100 : u.totalBytes > 0 ? Math.round((u.uploadedBytes / u.totalBytes) * 100) : 0;
      const fillCls = u.status === "completed" ? "done" : u.status === "error" || u.status === "aborted" ? "error" : "";
      const statusText =
        u.status === "completed"
          ? `Committed v${u.versionNum || 1} · SHA-256 verified`
          : u.status === "aborted"
            ? "Aborted"
            : u.status === "error"
              ? u.error || "Failed"
              : `Part ${u.partsDone}/${u.partsTotal} · ${pct}%`;
      const canAbort = ["hashing", "initiating", "uploading"].includes(u.status);
      return `
        <div class="upload-item" data-upload-local="${escapeHtml(u.localId)}">
          <div class="upload-item-top">
            <span class="upload-item-name" title="${escapeHtml(u.name)}">${escapeHtml(u.name)}</span>
            ${canAbort ? `<button type="button" class="btn btn-danger btn-xs" data-abort-upload="${escapeHtml(u.localId)}">Abort</button>` : `<span class="tabular">${escapeHtml(formatBytes(u.totalBytes))}</span>`}
          </div>
          <div class="progress-track"><div class="progress-fill ${fillCls}" data-progress-pct="${pct}"></div></div>
          <div class="upload-item-meta tabular">
            <span>${escapeHtml(statusText)}</span>
            <span>${escapeHtml(formatBytes(u.uploadedBytes))} / ${escapeHtml(formatBytes(u.totalBytes))}</span>
          </div>
        </div>
      `;
    })
    .join("");

  // Set dynamic bar widths via CSSOM (strict CSP compliance without inline style attributes)
  list.querySelectorAll(".progress-fill").forEach((bar) => {
    bar.style.width = `${bar.dataset.progressPct || 0}%`;
  });
}

function renderShareLinks() {
  document.getElementById("share-links-count").textContent = String(state.shareLinks.length);
  const list = document.getElementById("share-links-list");
  if (state.shareLinks.length === 0) {
    list.innerHTML = `<div class="muted-note">No share links created for this item yet.</div>`;
    return;
  }
  const nowIso = new Date().toISOString();
  list.innerHTML = state.shareLinks
    .map((s) => {
      const revoked = Boolean(s.revokedAt);
      const expired = !revoked && s.expiresAt <= nowIso;
      const statusChip = revoked
        ? `<span class="status-chip status-danger">Revoked</span>`
        : expired
          ? `<span class="status-chip status-warning">Expired</span>`
          : `<span class="status-chip status-success">Active</span>`;
      return `
        <div class="share-link-row">
          <div class="share-link-meta">
            <div class="share-link-badges">
              ${statusChip}
              <span class="role-chip role-${escapeHtml(s.role)}">${escapeHtml(s.role)}</span>
              <span class="scope-tag">${s.allowDownload ? "Downloads On" : "View Only"}</span>
              ${s.hasPassword ? `<span class="scope-tag">${svgIcon("lock", 11)}<span>Protected</span></span>` : ""}
            </div>
            <div class="share-link-dates tabular">Expires ${escapeHtml(formatDate(s.expiresAt))} · created by @${escapeHtml(s.createdBy)}</div>
          </div>
          ${
            !revoked
              ? `<button type="button" class="btn btn-danger btn-xs" data-revoke-share="${escapeHtml(s.id)}">Revoke</button>`
              : ""
          }
        </div>
      `;
    })
    .join("");
}

function renderQuantiMeta() {
  const scopesBar = document.getElementById("quanti-scopes-bar");
  scopesBar.innerHTML = state.actor.scopes
    .map((s) => `<span class="scope-tag mono">${escapeHtml(s)}</span>`)
    .join("");

  const ctxPill = document.getElementById("quanti-context-pill");
  if (state.selectedNode && !state.quantiContextDetached) {
    ctxPill.hidden = false;
    document.getElementById("quanti-context-label").textContent = `Context: ${state.selectedNode.name}`;
  } else {
    ctxPill.hidden = true;
  }
}

function renderMcpCatalog() {
  document.getElementById("mcp-tools-count").textContent = String(state.mcpTools.length);
  const el = document.getElementById("quanti-tools-catalog");
  el.innerHTML = state.mcpTools
    .map((t) => {
      const cls = t.accessLevel === "destructive" ? "status-danger" : t.accessLevel === "write" ? "status-warning" : "status-info";
      return `
        <div class="mcp-tool-row">
          <span class="mono">${escapeHtml(t.name)}</span>
          <span class="status-chip ${cls}">${escapeHtml(t.accessLevel)}</span>
        </div>
      `;
    })
    .join("");
}

function renderQuantiMessages() {
  const el = document.getElementById("quanti-messages");
  el.innerHTML = state.quantiMessages
    .map((m) => {
      const traceHtml = m.trace
        ? `
          <div class="trace-row">
            <span class="mono">${escapeHtml(m.trace.tool)}</span>
            <span class="tabular mono">${escapeHtml(m.trace.status)} · ${m.trace.durationMs}ms</span>
          </div>
        `
        : "";
      return `
        <div class="quanti-msg ${m.role === "user" ? "user" : ""}">
          <div>${escapeHtml(m.text)}</div>
          ${traceHtml}
        </div>
      `;
    })
    .join("");
  el.scrollTop = el.scrollHeight;
}

// --- View / Modal / Theme Helpers ---

function openModal(id) {
  document.getElementById(id).hidden = false;
}

function closeModal(id) {
  document.getElementById(id).hidden = true;
}

function syncInspectorVisibility() {
  const panel = document.getElementById("inspector-panel");
  panel.classList.toggle("collapsed", !state.inspectorOpen);
}

function toggleMobileSidebar(forceOpen = null) {
  const sidebar = document.getElementById("sidebar");
  const backdrop = document.getElementById("mobile-backdrop");
  const next = forceOpen === null ? !sidebar.classList.contains("open") : forceOpen;
  sidebar.classList.toggle("open", next);
  backdrop.hidden = !next;
}

function setViewMode(mode) {
  state.viewMode = mode === "grid" ? "grid" : "list";
  const listBtn = document.getElementById("view-list-btn");
  const gridBtn = document.getElementById("view-grid-btn");
  listBtn.classList.toggle("active", state.viewMode === "list");
  listBtn.setAttribute("aria-pressed", String(state.viewMode === "list"));
  gridBtn.classList.toggle("active", state.viewMode === "grid");
  gridBtn.setAttribute("aria-pressed", String(state.viewMode === "grid"));
  renderFiles();
}

function toggleTheme() {
  const html = document.documentElement;
  const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", next);
  document.getElementById("theme-icon-sun").hidden = next === "dark";
  document.getElementById("theme-icon-moon").hidden = next === "light";
  try {
    localStorage.setItem("quantdrive-theme", next);
  } catch {
    // ignore
  }
}

function updateNavActiveClass() {
  document.querySelectorAll("#primary-nav .nav-item").forEach((btn) => {
    const active = btn.dataset.nav === state.nav;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
}

async function switchNav(nav) {
  state.nav = nav;
  state.searchQuery = "";
  document.getElementById("global-search-input").value = "";
  if (nav !== "my-drive") {
    state.folderStack = [];
  }
  updateNavActiveClass();
  renderDrivesAndQuota();
  toggleMobileSidebar(false);
  await loadNodes();
}

async function switchIdentity(identityId) {
  const next = IDENTITIES.find((i) => i.id === identityId);
  if (!next) return;
  state.actor = next;
  state.activeDriveId = null;
  state.folderStack = [];
  state.searchQuery = "";
  state.quantiMessages = [];
  document.getElementById("global-search-input").value = "";
  clearSelection();
  renderActorHeader();
  renderOrgSwitcher();
  closeModal("org-switcher-modal");
  showToast(`Switched QuantID to @${next.userId} · ${next.orgName}`);
  await refreshAll();
  renderQuantiMeta();
}

// --- Event Wiring ---

function bindEvents() {
  // Mobile sidebar
  document.getElementById("mobile-menu-btn").addEventListener("click", () => toggleMobileSidebar(true));
  document.getElementById("sidebar-close-btn").addEventListener("click", () => toggleMobileSidebar(false));
  document.getElementById("mobile-backdrop").addEventListener("click", () => toggleMobileSidebar(false));

  // New menu popover
  const newBtn = document.getElementById("new-menu-btn");
  const newMenu = document.getElementById("new-menu-popover");
  newBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = newMenu.hidden;
    newMenu.hidden = !opening;
    newBtn.setAttribute("aria-expanded", String(opening));
  });
  newMenu.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;
    newMenu.hidden = true;
    newBtn.setAttribute("aria-expanded", "false");
    toggleMobileSidebar(false);
    if (btn.dataset.action === "upload-file") document.getElementById("file-upload-input").click();
    if (btn.dataset.action === "new-folder") openPromptModal("folder");
    if (btn.dataset.action === "new-space") openPromptModal("space");
  });
  document.addEventListener("click", () => {
    if (!newMenu.hidden) {
      newMenu.hidden = true;
      newBtn.setAttribute("aria-expanded", "false");
    }
  });

  // Primary nav
  document.getElementById("primary-nav").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-nav]");
    if (btn) switchNav(btn.dataset.nav);
  });

  // Drives list & add space
  document.getElementById("drives-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-drive-id]");
    if (!btn) return;
    state.activeDriveId = btn.dataset.driveId;
    state.nav = "my-drive";
    state.folderStack = [];
    updateNavActiveClass();
    renderDrivesAndQuota();
    toggleMobileSidebar(false);
    await loadNodes();
  });
  document.getElementById("add-space-btn").addEventListener("click", () => openPromptModal("space"));

  // Topbar search & Cmd+K
  document.getElementById("global-search-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    state.searchQuery = document.getElementById("global-search-input").value;
    await loadNodes();
  });
  document.getElementById("global-search-input").addEventListener("input", async (e) => {
    state.searchQuery = e.target.value;
    await loadNodes();
  });
  document.getElementById("clear-search-btn").addEventListener("click", async () => {
    state.searchQuery = "";
    document.getElementById("global-search-input").value = "";
    await loadNodes();
  });
  document.getElementById("cmdk-trigger-btn").addEventListener("click", openCmdK);

  // Theme, Quanti AI, QuantID Switcher
  document.getElementById("theme-toggle-btn").addEventListener("click", toggleTheme);
  document.getElementById("quanti-trigger-btn").addEventListener("click", () => openQuantiDrawer());
  document.getElementById("org-switcher-btn").addEventListener("click", () => {
    renderOrgSwitcher();
    openModal("org-switcher-modal");
  });
  document.getElementById("switcher-orgs-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-switch-identity]");
    if (btn) switchIdentity(btn.dataset.switchIdentity);
  });

  // Stage toolbar
  document.getElementById("toolbar-upload-btn").addEventListener("click", () => document.getElementById("file-upload-input").click());
  document.getElementById("toolbar-folder-btn").addEventListener("click", () => openPromptModal("folder"));
  document.getElementById("empty-upload-btn").addEventListener("click", () => document.getElementById("file-upload-input").click());
  document.getElementById("empty-sample-btn").addEventListener("click", seedSampleWorkspace);
  document.getElementById("dismiss-quick-access-btn").addEventListener("click", () => {
    state.hideQuickAccess = true;
    renderQuickAccess();
  });

  document.getElementById("sort-select").addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    state.nodes = sortNodes(state.nodes);
    renderFiles();
  });
  document.getElementById("view-list-btn").addEventListener("click", () => setViewMode("list"));
  document.getElementById("view-grid-btn").addEventListener("click", () => setViewMode("grid"));
  document.getElementById("toggle-inspector-btn").addEventListener("click", () => {
    state.inspectorOpen = !state.inspectorOpen;
    syncInspectorVisibility();
  });
  document.getElementById("inspector-close-btn").addEventListener("click", () => {
    state.inspectorOpen = false;
    syncInspectorVisibility();
  });

  let lastCompactViewport = window.innerWidth < 1180;
  window.addEventListener("resize", () => {
    const isCompact = window.innerWidth < 1180;
    if (isCompact !== lastCompactViewport) {
      lastCompactViewport = isCompact;
      state.inspectorOpen = !isCompact;
      syncInspectorVisibility();
    }
  });

  // Breadcrumbs
  document.getElementById("breadcrumbs").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-crumb-depth]");
    if (!btn) return;
    const depth = Number(btn.dataset.crumbDepth);
    state.folderStack = depth < 0 ? [] : state.folderStack.slice(0, depth + 1);
    await loadNodes();
  });

  // Quick Access clicks
  document.getElementById("quick-access-grid").addEventListener("click", (e) => {
    const card = e.target.closest("[data-select-node]");
    if (card) selectNode(card.dataset.selectNode);
  });

  // File rows & cards
  const filesContainer = document.getElementById("files-container");
  filesContainer.addEventListener("click", async (e) => {
    const actionBtn = e.target.closest("[data-row-action]");
    if (actionBtn) {
      e.stopPropagation();
      const nodeId = actionBtn.dataset.nodeId;
      const node = state.nodes.find((n) => n.id === nodeId);
      const act = actionBtn.dataset.rowAction;
      if (act === "share" && node) await openShareModal(node);
      if (act === "download") await handleDownloadFile(nodeId);
      if (act === "inspect") {
        state.inspectorOpen = true;
        syncInspectorVisibility();
        await selectNode(nodeId);
      }
      if (act === "trash") {
        try {
          await apiRequest(`/v1/files/${encodeURIComponent(nodeId)}`, { method: "DELETE" });
          showToast(`Moved "${node?.name || "item"}" to Trash`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
      if (act === "purge") {
        try {
          await apiRequest(`/v1/files/${encodeURIComponent(nodeId)}?permanent=true`, { method: "DELETE" });
          showToast(`Permanently deleted "${node?.name || "item"}"`);
          await refreshAll();
        } catch (err) {
          showToast(err.message, "error");
        }
      }
      return;
    }

    const row = e.target.closest("[data-node-id]");
    if (!row) return;
    await selectNode(row.dataset.nodeId, { openInspectorOnMobile: false });
  });

  filesContainer.addEventListener("dblclick", async (e) => {
    const row = e.target.closest("[data-node-id]");
    if (!row) return;
    const node = state.nodes.find((n) => n.id === row.dataset.nodeId);
    if (!node || node.trashedAt) return;
    if (node.kind === "folder") {
      state.nav = "my-drive";
      state.activeDriveId = node.driveId;
      state.folderStack.push({ id: node.id, name: node.name });
      updateNavActiveClass();
      await loadNodes();
    } else {
      state.inspectorOpen = true;
      syncInspectorVisibility();
      await selectNode(node.id);
    }
  });

  // File inputs & Drag-and-Drop
  document.getElementById("file-upload-input").addEventListener("change", (e) => {
    uploadFilesChunked(e.target.files);
    e.target.value = "";
  });
  document.getElementById("version-upload-input").addEventListener("change", (e) => {
    if (state.selectedNode && state.selectedNode.kind === "file") {
      uploadFilesChunked(e.target.files, { targetNodeId: state.selectedNode.id });
    }
    e.target.value = "";
  });

  let dragCounter = 0;
  const workspace = document.getElementById("workspace");
  const overlay = document.getElementById("dropzone-overlay");
  workspace.addEventListener("dragenter", (e) => {
    e.preventDefault();
    dragCounter += 1;
    overlay.hidden = false;
  });
  workspace.addEventListener("dragover", (e) => {
    e.preventDefault();
  });
  workspace.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) overlay.hidden = true;
  });
  workspace.addEventListener("drop", (e) => {
    e.preventDefault();
    dragCounter = 0;
    overlay.hidden = true;
    if (e.dataTransfer?.files?.length) {
      uploadFilesChunked(e.dataTransfer.files);
    }
  });

  // Inspector actions & tabs
  document.getElementById("insp-download-btn").addEventListener("click", () => {
    if (state.selectedNode) handleDownloadFile(state.selectedNode.id);
  });
  document.getElementById("insp-new-version-btn").addEventListener("click", () => {
    document.getElementById("version-upload-input").click();
  });
  document.getElementById("insp-share-btn").addEventListener("click", () => {
    if (state.selectedNode) openShareModal(state.selectedNode);
  });
  document.getElementById("insp-rename-btn").addEventListener("click", () => {
    if (state.selectedNode) openPromptModal("rename", state.selectedNode);
  });
  document.getElementById("insp-trash-btn").addEventListener("click", async () => {
    if (!state.selectedNode) return;
    const isTrashed = Boolean(state.selectedNode.trashedAt);
    try {
      await apiRequest(
        `/v1/files/${encodeURIComponent(state.selectedNode.id)}${isTrashed ? "?permanent=true" : ""}`,
        { method: "DELETE" },
      );
      showToast(isTrashed ? "Permanently deleted item" : "Moved item to Trash");
      clearSelection();
      await refreshAll();
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.querySelectorAll(".insp-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.inspectorTab = tab.dataset.inspTab;
      document.querySelectorAll(".insp-tab").forEach((t) => {
        const active = t.dataset.inspTab === state.inspectorTab;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", String(active));
      });
      document.getElementById("insp-tab-versions").hidden = state.inspectorTab !== "versions";
      document.getElementById("insp-tab-acl").hidden = state.inspectorTab !== "acl";
    });
  });

  document.getElementById("versions-timeline").addEventListener("click", (e) => {
    const restoreBtn = e.target.closest("[data-restore-version]");
    if (restoreBtn && state.selectedNode) {
      handleRestoreVersion(state.selectedNode.id, Number(restoreBtn.dataset.restoreVersion));
      return;
    }
    const dlBtn = e.target.closest("[data-download-version]");
    if (dlBtn && state.selectedNode) {
      handleDownloadFile(state.selectedNode.id, Number(dlBtn.dataset.downloadVersion));
    }
  });

  // ACL Grant & Revoke
  document.getElementById("acl-grant-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selectedNode) return;
    const principalType = document.getElementById("acl-principal-type").value;
    const principalId = document.getElementById("acl-principal-id").value.trim();
    const role = document.getElementById("acl-role").value;
    if (!principalId) return;
    try {
      const res = await apiRequest(`/v1/files/${encodeURIComponent(state.selectedNode.id)}/acl`, {
        method: "POST",
        body: { principalType, principalId, role },
      });
      state.selectedAcl = res.acl || [];
      document.getElementById("acl-principal-id").value = "";
      renderInspector();
      showToast(`Granted ${role} ACL to ${principalType}:${principalId}`);
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  document.getElementById("acl-list").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-revoke-acl-type]");
    if (!btn || !state.selectedNode) return;
    try {
      const res = await apiRequest(
        `/v1/files/${encodeURIComponent(state.selectedNode.id)}/acl/${encodeURIComponent(btn.dataset.revokeAclType)}/${encodeURIComponent(btn.dataset.revokeAclId)}`,
        { method: "DELETE" },
      );
      state.selectedAcl = res.acl || [];
      renderInspector();
      showToast("Revoked ACL entry");
    } catch (err) {
      showToast(err.message, "error");
    }
  });

  // Upload Drawer controls
  document.getElementById("upload-drawer-toggle").addEventListener("click", () => {
    document.getElementById("upload-drawer").classList.toggle("collapsed");
  });
  document.getElementById("upload-drawer-clear").addEventListener("click", () => {
    state.uploads = [];
    renderUploadDrawer();
  });
  document.getElementById("upload-drawer-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-abort-upload]");
    if (btn) abortUploadEntry(btn.dataset.abortUpload);
  });

  // Share Modal controls
  document.getElementById("share-create-form").addEventListener("submit", handleCreateShareLink);
  document.getElementById("share-copy-btn").addEventListener("click", async () => {
    const url = document.getElementById("share-created-url").value;
    try {
      await navigator.clipboard.writeText(url);
      showToast("Copied share link URL");
    } catch {
      document.getElementById("share-created-url").select();
      showToast("Selected share link URL");
    }
  });
  document.getElementById("share-verify-btn").addEventListener("click", handleVerifyShareLink);
  document.getElementById("share-links-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-revoke-share]");
    if (btn) handleRevokeShareLink(btn.dataset.revokeShare);
  });

  // Prompt Modal
  document.getElementById("prompt-modal-form").addEventListener("submit", handlePromptSubmit);

  // Command Palette events
  const cmdkInput = document.getElementById("cmdk-input");
  cmdkInput.addEventListener("input", () => updateCmdKResults(cmdkInput.value));
  cmdkInput.addEventListener("keydown", async (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      state.cmdkActiveIdx = (state.cmdkActiveIdx + 1) % Math.max(1, state.cmdkEntries.length);
      renderCmdKResults();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      state.cmdkActiveIdx =
        (state.cmdkActiveIdx - 1 + Math.max(1, state.cmdkEntries.length)) % Math.max(1, state.cmdkEntries.length);
      renderCmdKResults();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = state.cmdkEntries[state.cmdkActiveIdx];
      closeModal("cmdk-modal");
      if (target) await target.run();
    }
  });
  document.getElementById("cmdk-results").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-cmdk-idx]");
    if (!btn) return;
    const entry = state.cmdkEntries[Number(btn.dataset.cmdkIdx)];
    closeModal("cmdk-modal");
    if (entry) await entry.run();
  });
  document.getElementById("cmdk-ask-quanti").addEventListener("click", () => {
    const q = cmdkInput.value.trim();
    closeModal("cmdk-modal");
    openQuantiDrawer(q);
  });

  // Quanti AI Drawer & Consent Sheet
  document.getElementById("quanti-close-btn").addEventListener("click", closeQuantiDrawer);
  document.querySelectorAll(".tier-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      state.quantiTier = pill.dataset.tier;
      document.querySelectorAll(".tier-pill").forEach((p) => p.classList.toggle("active", p.dataset.tier === state.quantiTier));
    });
  });
  document.getElementById("quanti-context-detach").addEventListener("click", () => {
    state.quantiContextDetached = true;
    renderQuantiMeta();
  });
  document.querySelectorAll("[data-quanti-cmd]").forEach((btn) => {
    btn.addEventListener("click", () => handleQuantiCommand(btn.dataset.quantiCmd));
  });
  document.getElementById("quanti-form").addEventListener("submit", handleQuantiSubmit);
  document.getElementById("consent-deny-btn").addEventListener("click", () => denyConsentSheet());
  document.getElementById("consent-approve-btn").addEventListener("click", approveConsentSheet);

  // Generic modal close triggers & backdrops
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target !== backdrop) return;
      if (backdrop.id === "consent-modal") {
        denyConsentSheet();
      } else {
        backdrop.hidden = true;
      }
    });
  });

  // Global keyboard shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+J, Escape)
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (document.getElementById("cmdk-modal").hidden) openCmdK();
      else closeModal("cmdk-modal");
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
      e.preventDefault();
      const drawer = document.getElementById("quanti-drawer");
      if (drawer.hidden) openQuantiDrawer();
      else closeQuantiDrawer();
      return;
    }
    if (e.key === "Escape") {
      if (!document.getElementById("consent-modal").hidden) {
        denyConsentSheet();
      } else if (!document.getElementById("cmdk-modal").hidden) {
        closeModal("cmdk-modal");
      } else if (!document.getElementById("share-modal").hidden) {
        closeModal("share-modal");
      } else if (!document.getElementById("org-switcher-modal").hidden) {
        closeModal("org-switcher-modal");
      } else if (!document.getElementById("prompt-modal").hidden) {
        closeModal("prompt-modal");
      } else if (!document.getElementById("quanti-drawer").hidden) {
        closeQuantiDrawer();
      } else {
        toggleMobileSidebar(false);
      }
    }
  });
}

// --- Bootstrap ---

async function bootstrap() {
  try {
    const savedTheme = localStorage.getItem("quantdrive-theme");
    if (savedTheme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
      document.getElementById("theme-icon-sun").hidden = true;
      document.getElementById("theme-icon-moon").hidden = false;
    }
  } catch {
    // ignore
  }

  bindEvents();
  syncInspectorVisibility();
  renderActorHeader();
  renderInspector();
  await Promise.all([loadHealth(), loadMcpCatalog(), refreshAll()]);
}

bootstrap();
