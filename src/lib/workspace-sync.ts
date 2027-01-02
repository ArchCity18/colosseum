import { DEFAULT_ACADEMIC_SETTINGS } from "./academic";
import {
  emptyWorkspace,
  parseWorkspaceData,
  type WorkspaceData,
} from "./local-workspace";

/**
 * Cross-device workspace sync: the pure merge layer.
 *
 * The workspace used to live only in this browser, scoped to the
 * signed-in account. It still lives there (offline study depends on
 * it), but each workspace key is now also a "section" that syncs to
 * the account through public.workspace_sections (migration 0018), so
 * the same student signing in on a phone and a laptop sees one
 * workspace.
 *
 * Why sections, not one blob or per-item rows:
 * - One blob would make every flashcard rating re-upload every chat
 *   and textbook chapter, and two devices editing different things
 *   would collide constantly.
 * - Per-item tables would need fifteen schemas mirroring the local
 *   zod shapes, kept in lockstep forever.
 * - A section per workspace key bounds each compare-and-swap push to
 *   the thing that actually changed, while the merge inside a section
 *   is per item, so concurrent edits to different decks still union.
 *
 * Merge rules (mergeSection), designed so two devices merging the
 * same pair of payloads always reach byte-identical results:
 * - List sections union by item id. Nothing is ever dropped just
 *   because the other side had never seen it, which is what makes
 *   first-login upload and "empty server never overwrites richer
 *   local" fall out naturally.
 * - The same id on both sides is last-write-wins by the item's meta
 *   timestamp (stamped when this device changed it; see
 *   stampChanges), falling back to the item's own updatedAt /
 *   createdAt for items that predate sync. Exact ties break on the
 *   canonical JSON so both devices pick the same winner.
 * - Deletions travel as tombstones: a tombstone at least as new as
 *   the item deletes it everywhere; an item edited after the
 *   tombstone resurrects. Without tombstones, union merge would
 *   resurrect every deleted deck from the other device forever.
 * - Settings sections are a single value, last-write-wins by
 *   valueUpdatedAt. An unstamped value (predates sync, or the
 *   untouched default) loses to any stamped one, so a fresh device
 *   with default settings never overwrites the student's real ones.
 *
 * Clock note (Stage 4): timestamps come from device clocks, but LWW
 * is bounded. A stamp further than MAX_CLOCK_SKEW_MS in the future
 * is clamped to now+skew for comparison and rewritten clamped in
 * the merged output (and server-side on push under 0027), so from
 * first contact with the server or a sane device a fast clock can
 * win for at most the skew window, never forever. The provider also stamps with a
 * server-corrected, monotonic clock (offset learned from the push
 * RPC's server_time, migration 0027; pre-migration from section
 * updated_at), and 0027 clamps stamps server-side on push.
 *
 * Tombstone GC (Stage 4): tombstones older than
 * TOMBSTONE_RETENTION_MS are pruned during merge. A device offline
 * longer than the horizon that still holds the deleted item can
 * resurrect it on return -- the accepted trade-off that bounds
 * tombstone growth; 180 days is far beyond a semester break.
 *
 * Mass-deletion guard (Stage 4): stampChanges refuses to mint
 * tombstones when a section suddenly loses >= half its items (and
 * >= MASS_DELETION_MIN_ITEMS) in one step, unless the caller passes
 * allowMassDeletion (the explicit delete-workspace / confirm-
 * deletion flows). A corrupt local copy collapsing to empty can
 * therefore never tombstone the account copy; the provider
 * quarantines the section and restores by union merge instead.
 *
 * Schema versioning (migration 0022): every payload carries
 * schemaVersion (and the row carries schema_version). Version 1 is
 * the original 0018 shape; payloads written before versioning have
 * no field and are version 1. A client that meets a NEWER version
 * than it understands must not merge or push that section -- it
 * would drop fields the new shape added -- so the provider treats
 * it as read-only, keeps local edits queued, syncs other sections,
 * and shows an update-needed status. Older payloads merge normally
 * and are upgraded on the next push. Bump
 * CURRENT_SYNC_SCHEMA_VERSION only with a payload-shape change,
 * and teach normalizePayload/mergeSection the new shape in the
 * same change.
 */

export const WORKSPACE_SECTIONS = [
  "chats",
  "textbooks",
  "groups",
  "tasks",
  "courses",
  "resources",
  "decks",
  "quizzes",
  "results",
  "academicSettings",
  "programme",
  "assistantHistoryCollapsed",
  "assistantStudyMode",
  "documentMeta",
  "confidenceLog",
  "agentMemory",
  "agentAudit",
  "guideState",
] as const;

export type WorkspaceSection = (typeof WORKSPACE_SECTIONS)[number];

/** Sections whose payload is a list of items merged by id. */
export const ARRAY_SECTIONS: readonly WorkspaceSection[] = [
  "chats",
  "textbooks",
  "groups",
  "tasks",
  "courses",
  "resources",
  "decks",
  "quizzes",
  "results",
  "documentMeta",
  "confidenceLog",
  "agentAudit",
];

/** Sections whose payload is one settings value, merged by LWW. */
export const VALUE_SECTIONS: readonly WorkspaceSection[] = [
  "academicSettings",
  "programme",
  "assistantHistoryCollapsed",
  "assistantStudyMode",
  "agentMemory",
  "guideState",
];

export function isWorkspaceSection(value: unknown): value is WorkspaceSection {
  return (
    typeof value === "string" &&
    (WORKSPACE_SECTIONS as readonly string[]).includes(value)
  );
}

export function isArraySection(section: WorkspaceSection): boolean {
  return ARRAY_SECTIONS.includes(section);
}

/** Payload shape version this client writes and understands. */
/**
 * v3: documentMeta markdown may come from PPTX/XLSX (source, units,
 * warnings). An older client would drop those items on write, so the
 * bump makes it treat documentMeta as read-only until it updates.
 * v2: documentMeta items may carry canonical markdown and chat
 * messages may carry a photo attachment (thumbnail + markdown).
 * Additive fields, but an old client would strip them on write, so
 * the version bump makes old clients treat upgraded sections as
 * read-only (migration 0022 already refuses downgrades server-side;
 * no new migration is needed for v2).
 */
/**
 * v7: agentMemory consentEpoch (monotonic consent/forget marker,
 * Stage E) and explicit-null value clears. An older client would
 * strip the epoch on write and could resurrect consent-off/forget,
 * so the bump makes it treat upgraded sections as read-only.
 * v6: topic/course on cards+questions, source on tasks, pacing
 * events in agentMemory (Stage 4 brain quality). Older clients
 * would strip those fields on write, so the bump makes them treat
 * the affected sections as read-only until they update.
 * v5: guideState (value) — Eddy welcome-tour state. Older clients
 * do not know the section; the bump keeps them from stripping it.
 * Migration 0028 teaches the section allow-list; without it the
 * tour state stays on-device and sync reports honestly.
 * v4: agentMemory (value) + agentAudit (list) sections. Older clients
 * do not know these sections; the bump keeps them from merging or
 * pushing payloads whose shape they would strip. Migration 0025
 * teaches the section allow-list; without it those two sections stay
 * local and sync reports honestly, other sections unaffected.
 */
export const CURRENT_SYNC_SCHEMA_VERSION = 7;

/** Version of payloads written before versioning existed. */
export const LEGACY_SYNC_SCHEMA_VERSION = 1;

/**
 * Version of a raw payload (or a bare version value): a valid
 * integer >= 1 as-is, anything else (missing, malformed) is the
 * legacy version. Never throws on hostile/stale server data.
 */
export function syncVersionOf(raw: unknown): number {
  const value =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).schemaVersion
      : raw;
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? value
    : LEGACY_SYNC_SCHEMA_VERSION;
}

/** True when a section was written by a newer client than this one. */
export function isNewerSyncVersion(version: number): boolean {
  return version > CURRENT_SYNC_SCHEMA_VERSION;
}

/**
 * Split sections into read-only (newer than this client understands:
 * do not merge, do not push) and writable. Sections with no known
 * remote version are writable.
 */
export function partitionSectionsByVersion(
  remoteVersions: Partial<Record<WorkspaceSection, number>>,
): { readOnly: WorkspaceSection[]; writable: WorkspaceSection[] } {
  const readOnly: WorkspaceSection[] = [];
  const writable: WorkspaceSection[] = [];
  for (const section of WORKSPACE_SECTIONS) {
    const version = remoteVersions[section];
    if (version !== undefined && isNewerSyncVersion(version)) readOnly.push(section);
    else writable.push(section);
  }
  return { readOnly, writable };
}

/** Per-section payload size bound, mirrored by the SQL check in 0018. */
export const MAX_SECTION_BYTES = 8 * 1024 * 1024;

/** How far ahead of now a stamp may be before it is clamped. */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/** Tombstones older than this are pruned during merge (see header). */
export const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60_000;

/** Mass-deletion guard thresholds (see header). */
export const MASS_DELETION_MIN_ITEMS = 10;
export const MASS_DELETION_RATIO = 0.5;

/** Clamp a stamp (ms) to at most now + MAX_CLOCK_SKEW_MS. */
export function clampStampMs(stampMs: number, nowMs: number): number {
  return Math.min(stampMs, nowMs + MAX_CLOCK_SKEW_MS);
}

/** Effective ISO stamp for comparison/output: future stamps clamped. */
export function effectiveStamp(stamp: string, nowMs: number): string {
  const ms = Date.parse(stamp);
  if (!Number.isFinite(ms)) return stamp;
  const clamped = clampStampMs(ms, nowMs);
  return clamped === ms ? stamp : new Date(clamped).toISOString();
}

/**
 * Next stamp from a server-corrected monotonic clock. candidate is
 * device time corrected by the learned server offset; stamps never
 * go backwards within the skew window (hybrid-logical-clock lite),
 * but a poisoned last stamp far in the future (fast clock before
 * correction) is abandoned instead of pinning every future stamp.
 */
export function nextStampMs(
  deviceNowMs: number,
  serverOffsetMs: number,
  lastStampMs: number,
): number {
  const candidate = deviceNowMs + serverOffsetMs;
  if (lastStampMs > candidate + MAX_CLOCK_SKEW_MS) return candidate;
  return Math.max(candidate, lastStampMs + 1);
}

/** Offset to add to device time to approximate server time. */
export function serverOffsetFrom(serverTimeIso: unknown, deviceNowMs: number): number | null {
  if (typeof serverTimeIso !== "string") return null;
  const serverMs = Date.parse(serverTimeIso);
  if (!Number.isFinite(serverMs)) return null;
  return serverMs - deviceNowMs;
}

export type SectionPayload = {
  /** Payload shape version; absent in pre-versioning payloads (= 1). */
  schemaVersion?: number;
  /** List sections: the items themselves. */
  items?: unknown[];
  /** List sections: item id -> ISO time this device last changed it. */
  meta?: Record<string, string>;
  /** List sections: item id -> ISO time it was deleted. */
  tombstones?: Record<string, string>;
  /** Settings sections: the single value (may be undefined = unset). */
  value?: unknown;
  /** Settings sections: ISO time the value last changed. */
  valueUpdatedAt?: string;
  /**
   * Snapshot-only form: item id -> content hash, with items stripped.
   * The persisted "last synced" snapshot uses this so keeping a
   * baseline for change detection does not double the workspace's
   * localStorage footprint. Never sent to the server.
   */
  itemHashes?: Record<string, string>;
};

export type SectionMap = Partial<Record<WorkspaceSection, SectionPayload>>;

const EPOCH = "1970-01-01T00:00:00.000Z";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Deterministic JSON: object keys sorted at every depth. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/** Small stable content hash for snapshot change detection. */
export function hashValue(value: unknown): string {
  const text = canonicalJson(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function sectionPayloadBytes(payload: SectionPayload): number {
  return new TextEncoder().encode(canonicalJson(payload)).length;
}

export function exceedsSectionLimit(payload: SectionPayload): boolean {
  return sectionPayloadBytes(payload) > MAX_SECTION_BYTES;
}

/**
 * Stable identity for a list item. Most items carry an id;
 * documentMeta is keyed by its storage path and confidenceLog entries
 * have no id, so their identity is the entry itself (when + how
 * confident + whether it was right). Two identical confidence entries
 * in the same millisecond would collapse into one on merge — the log
 * is a calibration sample, so that loss is acceptable and bounded.
 */
export function itemIdFor(section: WorkspaceSection, item: unknown): string | null {
  if (!isRecord(item)) return null;
  if (section === "documentMeta") {
    return typeof item.path === "string" && item.path ? item.path : null;
  }
  if (section === "confidenceLog") {
    if (typeof item.at !== "string" || typeof item.confidence !== "string") return null;
    return `${item.at}|${item.confidence}|${item.correct === true ? "1" : "0"}`;
  }
  return typeof item.id === "string" && item.id ? item.id : null;
}

/** The item's own clock, used when no sync meta stamp exists yet. */
function fallbackTimestamp(item: unknown): string {
  if (!isRecord(item)) return EPOCH;
  for (const field of ["updatedAt", "createdAt", "at"]) {
    const value = item[field];
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  }
  return EPOCH;
}

function laterIso(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

function sanitizeStampMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, stamp] of Object.entries(value)) {
    if (typeof stamp === "string" && Number.isFinite(Date.parse(stamp))) out[key] = stamp;
  }
  return out;
}

/**
 * Validate a payload arriving from the server (or storage) instead of
 * trusting its shape: items without a usable id are dropped, stamps
 * must parse as dates, and the snapshot-only itemHashes never survive
 * normalisation, so they can never be pushed back to the server.
 */
export function normalizePayload(section: WorkspaceSection, raw: unknown): SectionPayload {
  if (!isRecord(raw)) {
    return isArraySection(section)
      ? { schemaVersion: CURRENT_SYNC_SCHEMA_VERSION, items: [], meta: {}, tombstones: {} }
      : { schemaVersion: CURRENT_SYNC_SCHEMA_VERSION };
  }
  const schemaVersion = syncVersionOf(raw);
  if (isArraySection(section)) {
    const items = Array.isArray(raw.items)
      ? raw.items.filter((item) => itemIdFor(section, item) !== null).slice(0, 20_000)
      : [];
    return {
      schemaVersion,
      items,
      meta: sanitizeStampMap(raw.meta),
      tombstones: sanitizeStampMap(raw.tombstones),
    };
  }
  return {
    schemaVersion,
    value: raw.value,
    valueUpdatedAt:
      typeof raw.valueUpdatedAt === "string" && Number.isFinite(Date.parse(raw.valueUpdatedAt))
        ? raw.valueUpdatedAt
        : undefined,
  };
}

function emptyPayload(section: WorkspaceSection): SectionPayload {
  return isArraySection(section) ? { items: [], meta: {}, tombstones: {} } : {};
}

/** Split a workspace into section payloads, carrying sync stamps over. */
export function splitWorkspace(data: WorkspaceData, existing?: SectionMap): SectionMap {
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    const prior = existing?.[section];
    if (isArraySection(section)) {
      const items = (data[section as keyof WorkspaceData] as unknown[] | undefined) ?? [];
      const ids = new Set(items.map((item) => itemIdFor(section, item)).filter(Boolean));
      const meta: Record<string, string> = {};
      for (const [id, stamp] of Object.entries(prior?.meta ?? {})) {
        if (ids.has(id)) meta[id] = stamp;
      }
      out[section] = { schemaVersion: CURRENT_SYNC_SCHEMA_VERSION, items: [...items], meta, tombstones: { ...(prior?.tombstones ?? {}) } };
    } else {
      out[section] = {
        schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
        value: data[section as keyof WorkspaceData],
        valueUpdatedAt: prior?.valueUpdatedAt,
      };
    }
  }
  return out;
}

/** Reassemble a workspace from section payloads (validated on the way in). */
export function joinWorkspace(sections: SectionMap): WorkspaceData {
  const raw: Record<string, unknown> = { ...emptyWorkspace() };
  for (const section of WORKSPACE_SECTIONS) {
    const payload = sections[section];
    if (!payload) continue;
    raw[section] = isArraySection(section) ? payload.items ?? [] : payload.value;
  }
  return parseWorkspaceData(raw);
}

function itemSortKey(section: WorkspaceSection, item: unknown): string {
  // Deterministic order so both devices converge on identical payloads
  // regardless of which side was "local". Newest first like the lists
  // already render, except the confidence log, which is chronological
  // (its 500-entry cap keeps the tail), and documentMeta, by path.
  if (section === "confidenceLog") return fallbackTimestamp(item);
  if (section === "documentMeta") return isRecord(item) && typeof item.path === "string" ? item.path : "";
  if (section === "chats") return fallbackTimestamp(item);
  if (isRecord(item) && typeof item.createdAt === "string") return item.createdAt;
  return fallbackTimestamp(item);
}

function sortItems(section: WorkspaceSection, items: unknown[]): unknown[] {
  const ascending = section === "confidenceLog" || section === "documentMeta";
  return [...items].sort((a, b) => {
    const ka = itemSortKey(section, a);
    const kb = itemSortKey(section, b);
    if (ka !== kb) return ascending ? (ka < kb ? -1 : 1) : ka < kb ? 1 : -1;
    const ida = itemIdFor(section, a) ?? "";
    const idb = itemIdFor(section, b) ?? "";
    return ida < idb ? -1 : ida > idb ? 1 : 0;
  });
}

/**
 * Merge two payloads for one section. Symmetric by construction:
 * mergeSection(s, a, b) deep-equals mergeSection(s, b, a), which is
 * what lets two devices converge without a coordinator.
 */
export function mergeSection(
  section: WorkspaceSection,
  local: SectionPayload | undefined,
  remote: SectionPayload | undefined,
  nowMs: number = Date.now(),
): SectionPayload {
  const a = normalizePayload(section, local ?? emptyPayload(section));
  const b = normalizePayload(section, remote ?? emptyPayload(section));
  const schemaVersion = Math.max(
    CURRENT_SYNC_SCHEMA_VERSION,
    syncVersionOf(a),
    syncVersionOf(b),
  );

  if (!isArraySection(section)) {
    // Bounded LWW: future stamps clamp to now+skew (see header).
    const aTime = a.valueUpdatedAt ? clampStampMs(Date.parse(a.valueUpdatedAt), nowMs) : 0;
    const bTime = b.valueUpdatedAt ? clampStampMs(Date.parse(b.valueUpdatedAt), nowMs) : 0;
    // Stage E: an unset (undefined) value NEVER beats a set one,
    // however fresh its stamp. Undefined is what a corrupt local
    // copy parses to; a deliberate clear is explicit null (see
    // stampChanges), which competes by stamp like any real value.
    if (a.value === undefined || b.value === undefined) {
      const winner = a.value === undefined ? b : a;
      return {
        schemaVersion,
        value: winner.value,
        valueUpdatedAt: winner.valueUpdatedAt
          ? effectiveStamp(winner.valueUpdatedAt, nowMs)
          : undefined,
      };
    }
    // Stage E consent epoch: agentMemory carries a monotonic
    // consentEpoch bumped on every consent toggle and forget. The
    // higher epoch wins the whole blob regardless of stamps, so a
    // stale device with a later clock cannot resurrect consent-off
    // or forgotten items. The merged stamp is the later of the two
    // so the result also outranks stale copies in later merges.
    // Trade-off, deliberate: concurrent learning on the lower-epoch
    // device is discarded -- privacy (forget) outranks mastery data.
    if (section === "agentMemory") {
      const epochOf = (value: unknown): number => {
        if (!isRecord(value)) return 0;
        const epoch = value.consentEpoch;
        return typeof epoch === "number" && Number.isInteger(epoch) && epoch > 0
          ? epoch : 0;
      };
      const aEpoch = epochOf(a.value);
      const bEpoch = epochOf(b.value);
      if (aEpoch !== bEpoch) {
        const winner = aEpoch > bEpoch ? a : b;
        const later = aTime >= bTime ? a : b;
        return {
          schemaVersion,
          value: winner.value,
          valueUpdatedAt: later.valueUpdatedAt
            ? effectiveStamp(later.valueUpdatedAt, nowMs)
            : winner.valueUpdatedAt
              ? effectiveStamp(winner.valueUpdatedAt, nowMs)
              : undefined,
        };
      }
    }
    let winner: SectionPayload;
    if (aTime !== bTime) winner = aTime > bTime ? a : b;
    else winner = canonicalJson(a.value) >= canonicalJson(b.value) ? a : b;
    return {
      schemaVersion,
      value: winner.value,
      valueUpdatedAt: winner.valueUpdatedAt
        ? effectiveStamp(winner.valueUpdatedAt, nowMs)
        : undefined,
    };
  }

  const tombstones: Record<string, string> = {};
  for (const source of [a.tombstones ?? {}, b.tombstones ?? {}]) {
    for (const [id, stamp] of Object.entries(source)) {
      // GC: prune tombstones past the retention horizon on both
      // sides before union, so pruning sticks instead of the other
      // device re-adding them forever. Future stamps clamp first,
      // so a fast clock cannot make a fresh tombstone look old --
      // and a sane device never prunes a tombstone it has not held
      // for the full horizon by its own (server-corrected) clock.
      if (Date.parse(stamp) < nowMs - TOMBSTONE_RETENTION_MS) continue;
      const effective = effectiveStamp(stamp, nowMs);
      tombstones[id] = laterIso(tombstones[id], effective) as string;
    }
  }

  type Candidate = { item: unknown; stamp: string; explicitMeta?: string };
  const byId = new Map<string, Candidate[]>();
  for (const side of [a, b]) {
    for (const item of side.items ?? []) {
      const id = itemIdFor(section, item);
      if (!id) continue;
      const explicitMeta = side.meta?.[id]
        ? effectiveStamp(side.meta[id], nowMs)
        : undefined;
      const stamp = effectiveStamp(
        laterIso(explicitMeta, fallbackTimestamp(item)) as string,
        nowMs,
      );
      const list = byId.get(id) ?? [];
      list.push({ item, stamp, explicitMeta });
      byId.set(id, list);
    }
  }

  const items: unknown[] = [];
  const meta: Record<string, string> = {};
  for (const [id, candidates] of byId) {
    candidates.sort((x, y) => {
      const byTime = Date.parse(y.stamp) - Date.parse(x.stamp);
      if (byTime !== 0) return byTime;
      // Exact tie: canonical JSON decides, identically on both devices.
      const jx = canonicalJson(x.item);
      const jy = canonicalJson(y.item);
      return jx < jy ? 1 : jx > jy ? -1 : 0;
    });
    const winner = candidates[0];
    const tombstone = tombstones[id];
    // A tombstone at least as new as the item deletes it; an item
    // edited after the deletion resurrects.
    if (tombstone && Date.parse(tombstone) >= Date.parse(winner.stamp)) continue;
    items.push(winner.item);
    const explicit = candidates
      .map((candidate) => candidate.explicitMeta)
      .reduce<string | undefined>((acc, stamp) => laterIso(acc, stamp), undefined);
    if (explicit) meta[id] = explicit;
  }

  return { schemaVersion, items: sortItems(section, items), meta, tombstones };
}

export function mergeSectionMaps(
  local: SectionMap,
  remote: SectionMap,
  nowMs: number = Date.now(),
): SectionMap {
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    out[section] = mergeSection(section, local[section], remote[section], nowMs);
  }
  return out;
}

export type MassDeletion = {
  section: WorkspaceSection;
  previous: number;
  removed: number;
};

/**
 * Sections whose item count collapsed in one step past the guard
 * thresholds -- the signature of a corrupt/truncated local copy,
 * not of a student deleting items one by one (each of those stamps
 * incrementally against an updated snapshot).
 */
export function assessMassDeletion(
  prevSnapshot: SectionMap | undefined,
  nextData: WorkspaceData,
): MassDeletion[] {
  const out: MassDeletion[] = [];
  for (const section of WORKSPACE_SECTIONS) {
    if (!isArraySection(section)) continue;
    const prev = prevSnapshot?.[section];
    const prevIds = new Set<string>(Object.keys(prev?.itemHashes ?? {}));
    if (prev?.items) {
      for (const item of prev.items) {
        const id = itemIdFor(section, item);
        if (id) prevIds.add(id);
      }
    }
    if (prevIds.size < MASS_DELETION_MIN_ITEMS) continue;
    const items = (nextData[section as keyof WorkspaceData] as unknown[] | undefined) ?? [];
    const seen = new Set(
      items.map((item) => itemIdFor(section, item)).filter(Boolean) as string[],
    );
    const removed = [...prevIds].filter((id) => !seen.has(id)).length;
    if (
      removed >= MASS_DELETION_MIN_ITEMS &&
      removed >= prevIds.size * MASS_DELETION_RATIO
    ) {
      out.push({ section, previous: prevIds.size, removed });
    }
  }
  return out;
}

/**
 * Stamp what changed between the last synced snapshot and the current
 * workspace, producing the payloads to merge/push. Changed and new
 * items get meta = now; items present in the snapshot but gone now
 * become tombstones; unchanged items keep their old stamps, so a
 * rating on this device does not make every other deck look freshly
 * edited. The snapshot may be in hash form (items stripped).
 *
 * The engine seeds the first snapshot from the local workspace before
 * any sync, so pre-existing data is "unchanged" (fallback timestamps
 * rule) and only real edits from then on get fresh stamps — in
 * particular untouched default settings never outrank real ones.
 */
export function stampChanges(
  prevSnapshot: SectionMap | undefined,
  nextData: WorkspaceData,
  now: string,
  options?: {
    allowMassDeletion?: boolean;
    /**
     * Value sections held by quarantine/corruption (Stage E): the
     * previous snapshot value is carried unstamped instead of the
     * collapsed local value, so a corrupt agentMemory/guideState/
     * programme/toggle can never be stamped fresh and win LWW over
     * the account copy during the restore merge.
     */
    holdSections?: ReadonlySet<WorkspaceSection>;
  },
): SectionMap {
  const guarded = options?.allowMassDeletion
    ? new Set<WorkspaceSection>()
    : new Set(assessMassDeletion(prevSnapshot, nextData).map((entry) => entry.section));
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    const prev = prevSnapshot?.[section];
    if (!isArraySection(section)) {
      const value = nextData[section as keyof WorkspaceData];
      if (options?.holdSections?.has(section) && prev?.value !== undefined) {
        out[section] = {
          schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
          value: prev.value,
          valueUpdatedAt: prev.valueUpdatedAt,
        };
        continue;
      }
      // Explicit clear (Stage E): a value that was set in the
      // snapshot and is now unset is a deliberate clear (e.g.
      // programme removed) UNLESS quarantine held it above. Emit
      // null with a fresh stamp so the clear can win merges, while
      // bare undefined (corrupt/unset) never beats a set value.
      if (value === undefined && prev?.value !== undefined && prev?.value !== null) {
        out[section] = {
          schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
          value: null,
          valueUpdatedAt: now,
        };
        continue;
      }
      if (value === undefined && prev?.value === null) {
        // Already cleared; keep the clear and its stamp.
        out[section] = {
          schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
          value: null,
          valueUpdatedAt: prev.valueUpdatedAt,
        };
        continue;
      }
      // A corrupt local copy parses academicSettings back to the
      // untouched default; stamping that reset would overwrite the
      // student's real settings everywhere. Hold the previous value
      // unless the caller explicitly allows a mass reset.
      if (
        section === "academicSettings" &&
        !options?.allowMassDeletion &&
        prev?.value !== undefined &&
        canonicalJson(prev.value) !== canonicalJson(DEFAULT_ACADEMIC_SETTINGS) &&
        canonicalJson(value) === canonicalJson(DEFAULT_ACADEMIC_SETTINGS)
      ) {
        out[section] = {
          schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
          value: prev.value,
          valueUpdatedAt: prev.valueUpdatedAt,
        };
        continue;
      }
      const changed = !prev || canonicalJson(prev.value) !== canonicalJson(value);
      out[section] = {
        schemaVersion: CURRENT_SYNC_SCHEMA_VERSION,
        value,
        valueUpdatedAt: changed ? now : prev?.valueUpdatedAt,
      };
      continue;
    }
    const items = (nextData[section as keyof WorkspaceData] as unknown[] | undefined) ?? [];
    const prevHashes: Record<string, string> = { ...(prev?.itemHashes ?? {}) };
    if (prev?.items) {
      for (const item of prev.items) {
        const id = itemIdFor(section, item);
        if (id) prevHashes[id] = hashValue(item);
      }
    }
    const meta: Record<string, string> = {};
    const seen = new Set<string>();
    for (const item of items) {
      const id = itemIdFor(section, item);
      if (!id) continue;
      seen.add(id);
      if (prevHashes[id] === hashValue(item)) {
        if (prev?.meta?.[id]) meta[id] = prev.meta[id];
      } else {
        meta[id] = now;
      }
    }
    const tombstones: Record<string, string> = { ...(prev?.tombstones ?? {}) };
    // Mass-deletion guard: a collapsed section mints no tombstones.
    // Union merge with the account copy then restores the items
    // instead of the deletion propagating to every device.
    if (!guarded.has(section)) {
      for (const id of Object.keys(prevHashes)) {
        if (!seen.has(id)) tombstones[id] = laterIso(tombstones[id], now) as string;
      }
    }
    out[section] = { schemaVersion: CURRENT_SYNC_SCHEMA_VERSION, items: [...items], meta, tombstones };
  }
  return out;
}

/** Strip items down to hashes for the persisted snapshot. */
export function toSnapshotPayload(section: WorkspaceSection, payload: SectionPayload): SectionPayload {
  if (!isArraySection(section)) {
    return { value: payload.value, valueUpdatedAt: payload.valueUpdatedAt };
  }
  const itemHashes: Record<string, string> = {};
  for (const item of payload.items ?? []) {
    const id = itemIdFor(section, item);
    if (id) itemHashes[id] = hashValue(item);
  }
  return {
    itemHashes,
    meta: { ...(payload.meta ?? {}) },
    tombstones: { ...(payload.tombstones ?? {}) },
  };
}

export function toSnapshotMap(sections: SectionMap): SectionMap {
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    const payload = sections[section];
    if (payload) out[section] = toSnapshotPayload(section, payload);
  }
  return out;
}

/**
 * Has this section changed since the snapshot? Compares snapshot forms
 * so a full payload and its hash form compare equal. Item order is
 * ignored for list sections (hashes are keyed by id): a pure reorder
 * is not a sync-worthy change.
 */
export function sectionChanged(
  section: WorkspaceSection,
  prevSnapshot: SectionPayload | undefined,
  next: SectionPayload,
): boolean {
  if (!prevSnapshot) return !isEmptySectionPayload(section, next);
  const prevForm = prevSnapshot.itemHashes || !prevSnapshot.items
    ? prevSnapshot
    : toSnapshotPayload(section, prevSnapshot);
  return canonicalJson(prevForm) !== canonicalJson(toSnapshotPayload(section, next));
}

export function payloadsEqual(
  section: WorkspaceSection,
  a: SectionPayload | undefined,
  b: SectionPayload | undefined,
): boolean {
  return (
    canonicalJson(normalizePayload(section, a ?? emptyPayload(section))) ===
    canonicalJson(normalizePayload(section, b ?? emptyPayload(section)))
  );
}

/**
 * Nothing worth uploading: no items, no tombstones, and for settings
 * either unset or the untouched academic default with no stamp. This
 * keeps a fresh account from creating fifteen empty rows, and keeps
 * default settings from ever reaching the server.
 */
export function isEmptySectionPayload(section: WorkspaceSection, payload: SectionPayload): boolean {
  if (isArraySection(section)) {
    return (payload.items ?? []).length === 0 && Object.keys(payload.tombstones ?? {}).length === 0;
  }
  if (payload.value === undefined) return !payload.valueUpdatedAt;
  // An unstamped explicit clear has nothing to tell the server.
  if (payload.value === null) return !payload.valueUpdatedAt;
  if (section === "academicSettings" && !payload.valueUpdatedAt) {
    return canonicalJson(payload.value) === canonicalJson(DEFAULT_ACADEMIC_SETTINGS);
  }
  return false;
}

/** Per-section size against the 8 MiB sync ceiling, for honest UI. */
export type SectionSize = {
  section: WorkspaceSection;
  bytes: number;
  limit: number;
  ratio: number;
  level: "ok" | "warn" | "critical" | "over";
};

export const SECTION_SIZE_WARN_RATIO = 0.75;
export const SECTION_SIZE_CRITICAL_RATIO = 0.9;

export function sectionSizeReport(sections: SectionMap): SectionSize[] {
  const out: SectionSize[] = [];
  for (const section of WORKSPACE_SECTIONS) {
    const payload = sections[section];
    if (!payload) continue;
    const bytes = sectionPayloadBytes(payload);
    const ratio = bytes / MAX_SECTION_BYTES;
    out.push({
      section,
      bytes,
      limit: MAX_SECTION_BYTES,
      ratio,
      level:
        bytes > MAX_SECTION_BYTES ? "over"
        : ratio >= SECTION_SIZE_CRITICAL_RATIO ? "critical"
        : ratio >= SECTION_SIZE_WARN_RATIO ? "warn"
        : "ok",
    });
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/**
 * Persisted per-account sync state (dirty queue, revisions, snapshot
 * hashes, quarantine, clock correction). Kept in the pure layer so
 * interrupted-sync recovery and account-switch isolation are testable
 * without a browser: the queue is one JSON value under a per-account
 * key, written before any push is attempted, so a crash or reload
 * mid-sync resumes from exactly this state.
 */
export type PersistedSyncState = {
  pending: boolean;
  dirty: WorkspaceSection[];
  revisions: Partial<Record<WorkspaceSection, number>>;
  snapshot: SectionMap;
  lastSyncedAt: string | null;
  readOnly: WorkspaceSection[];
  /** Sections held from pushing pending recovery/confirmation. */
  quarantined: WorkspaceSection[];
  /** Learned server-clock offset (ms to add to device time). */
  serverOffsetMs: number;
  /** Last stamp issued by this device (monotonic clock state). */
  lastStampMs: number;
};

const STATE_PREFIX = "colosseum.workspace-sync.v1";

export function syncStateKeyFor(userId: string): string {
  return `${STATE_PREFIX}.${encodeURIComponent(userId)}`;
}

function sanitizeSnapshot(raw: unknown): SectionMap {
  const out: SectionMap = {};
  if (!raw || typeof raw !== "object") return out;
  for (const section of WORKSPACE_SECTIONS) {
    const payload = (raw as Record<string, unknown>)[section];
    if (!payload || typeof payload !== "object") continue;
    const record = payload as Record<string, unknown>;
    const stamps = (value: unknown, isHash = false): Record<string, string> => {
      const map: Record<string, string> = {};
      if (value && typeof value === "object") {
        for (const [key, stamp] of Object.entries(value as Record<string, unknown>)) {
          if (typeof stamp !== "string") continue;
          // Hashes are not dates; stamps must parse or be dropped.
          if (isHash || Number.isFinite(Date.parse(stamp))) map[key] = stamp;
        }
      }
      return map;
    };
    if ("itemHashes" in record || "meta" in record || "tombstones" in record) {
      out[section] = {
        itemHashes: stamps(record.itemHashes, true),
        meta: stamps(record.meta),
        tombstones: stamps(record.tombstones),
      };
    } else {
      out[section] = {
        value: record.value,
        valueUpdatedAt:
          typeof record.valueUpdatedAt === "string" &&
          Number.isFinite(Date.parse(record.valueUpdatedAt))
            ? record.valueUpdatedAt
            : undefined,
      };
    }
  }
  return out;
}

/**
 * Validate persisted sync state instead of trusting it: a corrupt
 * queue must degrade to "no state" (re-baseline + union merge, which
 * cannot delete) rather than crash or invent revisions/tombstones.
 * Unknown fields from older/newer clients are ignored/defaulted.
 */
export function sanitizePersistedSyncState(raw: unknown): PersistedSyncState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = raw as Record<string, unknown>;
  const revisions: Partial<Record<WorkspaceSection, number>> = {};
  if (parsed.revisions && typeof parsed.revisions === "object") {
    for (const [section, revision] of Object.entries(
      parsed.revisions as Record<string, unknown>,
    )) {
      if (
        isWorkspaceSection(section) &&
        typeof revision === "number" &&
        Number.isInteger(revision) &&
        revision >= 0
      ) {
        revisions[section] = revision;
      }
    }
  }
  const sectionList = (value: unknown): WorkspaceSection[] =>
    Array.isArray(value) ? [...new Set(value.filter(isWorkspaceSection))] : [];
  const finite = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return {
    pending: parsed.pending === true,
    dirty: sectionList(parsed.dirty),
    revisions,
    snapshot: sanitizeSnapshot(parsed.snapshot),
    lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
    readOnly: sectionList(parsed.readOnly),
    quarantined: sectionList(parsed.quarantined),
    serverOffsetMs: finite(parsed.serverOffsetMs),
    lastStampMs: finite(parsed.lastStampMs),
  };
}

/**
 * Per-section edit generations (Stage E). The provider increments a
 * section's generation on every recorded local edit and captures the
 * map when a sync run reads the local workspace. Sections whose
 * generation advanced while the run was pushing were edited during
 * the push: their dirty flag must survive the run and a rerun must
 * be queued, or the edit silently never syncs while the pill says
 * "Synced" (the pre-Stage-E bug).
 */
export type SectionGenerations = Partial<Record<WorkspaceSection, number>>;

export function sectionsEditedSince(
  captured: SectionGenerations,
  current: SectionGenerations,
): WorkspaceSection[] {
  return WORKSPACE_SECTIONS.filter(
    (section) => (current[section] ?? 0) > (captured[section] ?? 0),
  );
}

/**
 * Remove one account's persisted sync state (snapshot hashes plus
 * value-section values, which include agent memory/settings) from
 * this device. Sign-out and account deletion call this so a shared
 * device retains no memory/settings snapshot (Stage E).
 */
export function clearSyncStateFor(userId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(syncStateKeyFor(userId));
  } catch { /* storage unavailable: nothing retained to clear */ }
}
