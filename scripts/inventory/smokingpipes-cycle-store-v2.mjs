import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SMOKINGPIPES_CYCLE_SCHEMA_V2 = "smokingpipes-cycle-v2";
export const SMOKINGPIPES_STATE_SCHEMA_V2 = "smokingpipes-state-v2";

export const CYCLE_PHASES = new Set([
  "collecting",
  "details",
  "ready",
  "publishing",
  "done",
  "retryable",
]);

const LEGACY_PHASES = Object.freeze({
  new: "collecting",
  "collecting-list": "collecting",
  "list-ready": "collecting",
  "enriching-details": "details",
  "ready-to-bundle": "ready",
  "bundle-ready": "ready",
  "validating-release": "publishing",
  published: "done",
  "no-change": "done",
  "collection-retryable": "retryable",
  "release-retryable": "retryable",
  "manual-review-required": "retryable",
});

const TERMINAL_PHASES = new Set(["done"]);
const RESUMABLE_PHASES = new Set(["collecting", "details", "ready", "publishing", "retryable"]);
const TRANSITIONS = new Map([
  ["collecting", new Set(["collecting", "details", "ready", "retryable"])],
  ["details", new Set(["details", "ready", "retryable"])],
  ["ready", new Set(["ready", "publishing", "done", "retryable"])],
  ["publishing", new Set(["publishing", "done", "retryable"])],
  ["retryable", new Set(["collecting", "details", "ready", "publishing", "retryable"])],
  ["done", new Set()],
]);

export function canonicalSmokingpipesCyclePhase(phase) {
  const value = requiredText(phase, "phase");
  return LEGACY_PHASES[value] || value;
}

function migrateCyclePhase(cycle) {
  const previousPhase = String(cycle?.phase || "");
  const phase = canonicalSmokingpipesCyclePhase(previousPhase);
  if (phase === previousPhase) return cycle;
  const manual = previousPhase === "manual-review-required";
  return {
    ...cycle,
    phase,
    failure: manual
      ? { ...(cycle.failure || {}), requiresManualReview: true }
      : cycle.failure,
  };
}

function requiredText(value, field) {
  const normalized = String(value ?? "").trim();
  if (!normalized) throw new Error(`${field} is required`);
  return normalized;
}

function normalizedPath(value) {
  return path.resolve(String(value || "")).replace(/\\/g, "/").toLowerCase();
}

function isInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function assertExternalStateRoot({ stateRoot, worktreeRoot } = {}) {
  const resolved = path.resolve(requiredText(stateRoot, "StateRoot"));
  if (worktreeRoot && isInside(resolved, path.resolve(worktreeRoot))) {
    throw new Error("StateRoot must be outside the Git worktree");
  }
  if (/\/.git(?:\/|$)/i.test(normalizedPath(resolved))) {
    throw new Error("StateRoot must not be Git metadata");
  }
  return resolved;
}

export function cycleIdForDate(value = new Date()) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error("cycle date is invalid");
  return date.toISOString().slice(0, 10);
}

function asiaShanghaiDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.valueOf())) throw new Error("terminal completion time is invalid");
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function cycleDirectory(stateRoot, cycleId) {
  return path.join(stateRoot, "cycles", requiredText(cycleId, "cycleId"));
}

export function cyclePath(stateRoot, cycleId) {
  return path.join(cycleDirectory(stateRoot, cycleId), "cycle.json");
}

export function cyclePaths(stateRoot, cycleId) {
  const root = cycleDirectory(stateRoot, cycleId);
  return {
    root,
    cycle: path.join(root, "cycle.json"),
    legacyProgressiveState: path.join(root, "progressive-state-v1.json"),
    listSnapshot: path.join(root, "list", "snapshot.json"),
    listManifest: path.join(root, "list", "manifest.json"),
    inventoryDiff: path.join(root, "list", "diff.json"),
    detailQueue: path.join(root, "queues", "details.json"),
    bundleRoot: path.join(root, "bundles"),
    logs: path.join(root, "logs"),
  };
}

export function hashText(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function hashJson(value) {
  return hashText(JSON.stringify(value));
}

export async function hashFile(filePath) {
  const contents = await fs.promises.readFile(filePath);
  return crypto.createHash("sha256").update(contents).digest("hex");
}

export async function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.promises.readFile(filePath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw new Error(`unable to read JSON ${filePath}: ${error.message}`);
  }
}

export async function writeJsonAtomic(filePath, value, { compact = false } = {}) {
  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`
  );
  await fs.promises.writeFile(temporary, `${JSON.stringify(value, null, compact ? 0 : 2)}\n`, "utf8");
  try {
    await fs.promises.rename(temporary, filePath);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function createCycle({ cycleId = cycleIdForDate(), now = new Date().toISOString() } = {}) {
  return {
    schemaVersion: SMOKINGPIPES_CYCLE_SCHEMA_V2,
    source: "smokingpipes",
    cycleId,
    phase: "collecting",
    createdAt: now,
    updatedAt: now,
    attempts: {
      list: 0,
      details: 0,
      release: 0,
    },
    collection: {
      trustedSnapshot: null,
      pendingDetailIds: [],
      completedDetailIds: [],
      quarantinedDetailIds: [],
      observedCandidateCount: 0,
    },
    bundle: null,
    release: null,
    failure: null,
    history: [{ at: now, phase: "collecting", reason: "cycle-created" }],
  };
}

export function validateCycle(cycle) {
  const errors = [];
  if (!cycle || typeof cycle !== "object" || Array.isArray(cycle)) {
    return { valid: false, errors: ["cycle must be an object"] };
  }
  if (cycle.schemaVersion !== SMOKINGPIPES_CYCLE_SCHEMA_V2) {
    errors.push("unsupported cycle schemaVersion");
  }
  if (cycle.source !== "smokingpipes") errors.push("cycle source must be smokingpipes");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cycle.cycleId || ""))) {
    errors.push("cycleId must be YYYY-MM-DD");
  }
  if (!CYCLE_PHASES.has(cycle.phase)) errors.push("cycle phase is invalid");
  for (const field of ["createdAt", "updatedAt"]) {
    if (!Number.isFinite(Date.parse(cycle[field] || ""))) {
      errors.push(`cycle ${field} is invalid`);
    }
  }
  if (!cycle.attempts || typeof cycle.attempts !== "object") {
    errors.push("cycle attempts are invalid");
  }
  if (!cycle.collection || typeof cycle.collection !== "object") {
    errors.push("cycle collection is invalid");
  }
  if (!Array.isArray(cycle.history)) errors.push("cycle history is invalid");
  return { valid: errors.length === 0, errors };
}

export async function writeCycle(stateRoot, cycle) {
  const normalizedCycle = migrateCyclePhase(cycle);
  const validation = validateCycle(normalizedCycle);
  if (!validation.valid) {
    throw new Error(`cycle validation failed: ${validation.errors.join("; ")}`);
  }
  await writeJsonAtomic(cyclePath(stateRoot, normalizedCycle.cycleId), normalizedCycle);
  await writeJsonAtomic(path.join(stateRoot, "latest.json"), {
    schemaVersion: SMOKINGPIPES_STATE_SCHEMA_V2,
    cycleId: normalizedCycle.cycleId,
    phase: normalizedCycle.phase,
    updatedAt: normalizedCycle.updatedAt,
  });
  return normalizedCycle;
}

export async function readCycle(stateRoot, cycleId) {
  const stored = await readJson(cyclePath(stateRoot, cycleId), null);
  if (!stored) return null;
  const cycle = migrateCyclePhase(stored);
  const validation = validateCycle(cycle);
  if (!validation.valid) {
    throw new Error(`cycle validation failed: ${validation.errors.join("; ")}`);
  }
  return cycle;
}

async function canRecoverPrunedCycle(stateRoot, latest, cycleId, now) {
  const updatedAt = Date.parse(latest.updatedAt || "");
  if (
    latest.schemaVersion !== SMOKINGPIPES_STATE_SCHEMA_V2 ||
    !TERMINAL_PHASES.has(LEGACY_PHASES[latest.phase] || latest.phase) ||
    cycleId >= cycleIdForDate(now) ||
    !Number.isFinite(updatedAt) ||
    asiaShanghaiDateKey(updatedAt) >= asiaShanghaiDateKey(now)
  ) {
    return false;
  }

  // Retention removes the whole directory. A remaining directory can contain
  // a snapshot, queue or bundle that still needs operator review.
  try {
    await fs.promises.lstat(cycleDirectory(stateRoot, cycleId));
    return false;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const entries = await fs.promises.readdir(path.join(stateRoot, "cycles")).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry)) continue;
    if (!isTerminalCycle(await readCycle(stateRoot, entry))) return false;
  }
  return true;
}

/**
 * Resolve the one cycle a normal Daily invocation is allowed to operate on.
 * Only latest.json or an explicit cycle ID can select a historical cycle.
 */
export async function resolveActiveSmokingpipesCycle({
  stateRoot,
  cycleId = null,
  now = new Date(),
} = {}) {
  const explicitCycleId = String(cycleId || "").trim();
  if (explicitCycleId) {
    return { cycleId: explicitCycleId, source: "explicit", cycle: await readCycle(stateRoot, explicitCycleId) };
  }

  const latestPath = path.join(stateRoot, "latest.json");
  const latest = await readJson(latestPath, null);
  if (!latest) {
    return { cycleId: cycleIdForDate(now), source: "current-date", cycle: null };
  }
  const latestCycleId = String(latest?.cycleId || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(latestCycleId)) {
    throw new Error("latest.json is invalid: cycleId must be YYYY-MM-DD");
  }
  const cycle = await readCycle(stateRoot, latestCycleId);
  if (!cycle) {
    if (await canRecoverPrunedCycle(stateRoot, latest, latestCycleId, now)) {
      return {
        cycleId: cycleIdForDate(now),
        source: "current-date",
        cycle: null,
        prunedLatest: latest,
      };
    }
    throw new Error(`latest.json points to a missing cycle: ${latestCycleId}`);
  }
  if (latest.phase && canonicalSmokingpipesCyclePhase(latest.phase) !== cycle.phase) {
    throw new Error(`latest.json phase does not match cycle ${latestCycleId}`);
  }
  // This retained cycle contains expired Black Friday prices. Leave it
  // available for explicit inspection and restart the scheduled collection.
  if (
    latestCycleId === "2026-11-27" &&
    asiaShanghaiDateKey(now) >= "2026-12-01" &&
    cycle.phase === "retryable" &&
    cycle.failure?.stage === "bundle-build" &&
    cycle.failure?.message === "bundle selected IDs exceed maxAutoApply: 3233 > 2000" &&
    cycle.failure?.requiresManualReview !== true &&
    cycle.collection.pendingDetailIds?.length === 0 &&
    !cycle.bundle &&
    !cycle.release
  ) {
    return { cycleId: cycleIdForDate(now), source: "current-date", cycle: null, supersededLatest: latest };
  }
  if (RESUMABLE_PHASES.has(cycle.phase)) {
    return { cycleId: latestCycleId, source: "latest", cycle };
  }
  if (TERMINAL_PHASES.has(cycle.phase)) {
    const completedAt = cycle.release?.publishedAt || cycle.updatedAt;
    if (asiaShanghaiDateKey(completedAt) === asiaShanghaiDateKey(now)) {
      return { cycleId: latestCycleId, source: "same-day-terminal", cycle };
    }
    return { cycleId: cycleIdForDate(now), source: "current-date", cycle: null };
  }
  throw new Error(`latest cycle has an unsupported phase: ${cycle.phase}`);
}

export async function loadOrCreateCycle({ stateRoot, cycleId = cycleIdForDate(), now } = {}) {
  const existing = await readCycle(stateRoot, cycleId);
  if (existing) return { cycle: existing, created: false };
  const cycle = createCycle({ cycleId, now });
  await writeCycle(stateRoot, cycle);
  return { cycle, created: true };
}

export async function transitionCycle({
  stateRoot,
  cycle,
  phase,
  reason,
  patch = {},
  now = new Date().toISOString(),
} = {}) {
  const nextPhase = canonicalSmokingpipesCyclePhase(phase);
  if (!CYCLE_PHASES.has(nextPhase)) throw new Error(`unsupported cycle phase: ${nextPhase}`);
  if (cycle.phase !== nextPhase && !TRANSITIONS.get(cycle.phase)?.has(nextPhase)) {
    throw new Error(`illegal cycle transition: ${cycle.phase} -> ${nextPhase}`);
  }
  const next = {
    ...cycle,
    ...patch,
    phase: nextPhase,
    updatedAt: now,
    failure: patch.failure === undefined && nextPhase !== "retryable" ? null : patch.failure,
    history: [
      ...(cycle.history || []),
      { at: now, phase: nextPhase, reason: String(reason || "state-update") },
    ],
  };
  await writeCycle(stateRoot, next);
  return next;
}

export function isTerminalCycle(cycle) {
  return TERMINAL_PHASES.has(cycle?.phase);
}

export function stateLockPath(stateRoot) {
  return path.join(stateRoot, "locks", "daily.lock");
}

export async function acquireOwnerTokenLock({
  stateRoot,
  ownerToken = crypto.randomUUID(),
  command = "smokingpipes-v2",
  staleAfterMs = 4 * 60 * 60 * 1000,
  now = new Date().toISOString(),
} = {}) {
  const lockPath = stateLockPath(stateRoot);
  await fs.promises.mkdir(path.dirname(lockPath), { recursive: true });
  const payload = {
    schemaVersion: SMOKINGPIPES_STATE_SCHEMA_V2,
    ownerToken,
    pid: process.pid,
    hostname: os.hostname(),
    command,
    acquiredAt: now,
    heartbeatAt: now,
  };
  try {
    const handle = await fs.promises.open(lockPath, "wx");
    try {
      await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    return { acquired: true, lockPath, ownerToken, payload };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const existing = await readJson(lockPath, null);
    const heartbeatMs = Date.parse(existing?.heartbeatAt || "");
    const stale =
      Number.isFinite(heartbeatMs) &&
      Date.now() - heartbeatMs > Math.max(1, Number(staleAfterMs) || 0);
    return {
      acquired: false,
      status: stale ? "stale-lock-requires-manual-recovery" : "already-running",
      lockPath,
      existing,
    };
  }
}

export async function heartbeatOwnerTokenLock({ stateRoot, ownerToken, now = new Date().toISOString() } = {}) {
  const lockPath = stateLockPath(stateRoot);
  const lock = await readJson(lockPath, null);
  if (!lock || lock.ownerToken !== ownerToken) {
    throw new Error("owner-token lock is not held by this process");
  }
  lock.heartbeatAt = now;
  await writeJsonAtomic(lockPath, lock);
  return lock;
}

export async function releaseOwnerTokenLock({ stateRoot, ownerToken } = {}) {
  const lockPath = stateLockPath(stateRoot);
  const lock = await readJson(lockPath, null);
  if (!lock) return { released: false, reason: "missing" };
  if (lock.ownerToken !== ownerToken) {
    return { released: false, reason: "owner-token-mismatch" };
  }
  await fs.promises.rm(lockPath, { force: true });
  return { released: true };
}

async function appendLedger(filePath, entry, key) {
  const existing = await readJson(filePath, {
    schemaVersion: SMOKINGPIPES_STATE_SCHEMA_V2,
    entries: [],
  });
  const entries = Array.isArray(existing.entries) ? existing.entries : [];
  const index = entries.findIndex((item) => item?.[key] === entry?.[key]);
  const nextEntries = index >= 0
    ? entries.map((item, itemIndex) => (itemIndex === index ? entry : item))
    : [...entries, entry];
  const next = {
    schemaVersion: SMOKINGPIPES_STATE_SCHEMA_V2,
    entries: nextEntries,
    updatedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(filePath, next);
  return next;
}

export async function recordPublishedBundle({ stateRoot, bundleId, cycleId, commitSha = null, now = new Date().toISOString() } = {}) {
  return appendLedger(
    path.join(stateRoot, "ledger", "published-bundles.json"),
    { bundleId: requiredText(bundleId, "bundleId"), cycleId, commitSha, publishedAt: now },
    "bundleId"
  );
}

export async function findPublishedBundle(stateRoot, bundleId) {
  const ledger = await readJson(path.join(stateRoot, "ledger", "published-bundles.json"), { entries: [] });
  return (ledger.entries || []).find((entry) => entry.bundleId === bundleId) || null;
}

export async function recordQuarantinedProduct({
  stateRoot,
  sourceProductId,
  reason,
  cycleId,
  now = new Date().toISOString(),
} = {}) {
  return appendLedger(
    path.join(stateRoot, "ledger", "quarantined-products.json"),
    {
      sourceProductId: requiredText(sourceProductId, "sourceProductId"),
      reason: String(reason || "unspecified"),
      cycleId,
      updatedAt: now,
    },
    "sourceProductId"
  );
}

export async function cleanupRetention({
  stateRoot,
  keepDays = 14,
  keepPublishedBundles = 10,
  now = Date.now(),
} = {}) {
  const latest = await readJson(path.join(stateRoot, "latest.json"), null);
  const cyclesRoot = path.join(stateRoot, "cycles");
  const names = await fs.promises.readdir(cyclesRoot).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const removedCycles = [];
  for (const name of names) {
    if (name === latest?.cycleId || !/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
    const cycle = await readCycle(stateRoot, name);
    const ageMs = now - Date.parse(`${name}T00:00:00.000Z`);
    if (isTerminalCycle(cycle) && ageMs > keepDays * 24 * 60 * 60 * 1000) {
      await fs.promises.rm(cycleDirectory(stateRoot, name), { recursive: true, force: true });
      removedCycles.push(name);
    }
  }
  const ledgerPath = path.join(stateRoot, "ledger", "published-bundles.json");
  const ledger = await readJson(ledgerPath, null);
  if (ledger?.entries?.length > keepPublishedBundles) {
    ledger.entries = ledger.entries
      .sort((left, right) => String(right.publishedAt).localeCompare(String(left.publishedAt)))
      .slice(0, keepPublishedBundles);
    await writeJsonAtomic(ledgerPath, ledger);
  }
  return { removedCycles };
}

async function main() {
  const options = new Map(
    process.argv.slice(2).map((argument) => {
      const [key, ...parts] = argument.replace(/^--/, "").split("=");
      return [key, parts.join("=") || true];
    })
  );
  const stateRoot = options.get("state-root");
  if (!stateRoot) throw new Error("--state-root is required");
  if (options.has("status")) {
    const latest = await readJson(path.join(stateRoot, "latest.json"), null);
    const cycle = latest?.cycleId ? await readCycle(stateRoot, latest.cycleId) : null;
    console.log(JSON.stringify({ stateRoot: path.resolve(stateRoot), latest, cycle }, null, 2));
    return;
  }
  throw new Error("supported command: --state-root=<path> --status");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1"))) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
