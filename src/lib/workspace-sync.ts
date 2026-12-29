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
 * Clock note: timestamps come from device clocks. A device whose
 * clock is far ahead can win conflicts it should lose; that is the
 * accepted cost of offline-first LWW without a server clock per item.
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
 * v4: agentMemory (value) + agentAudit (list) sections. Older clients
 * do not know these sections; the bump keeps them from merging or
 * pushing payloads whose shape they would strip. Migration 0025
 * teaches the section allow-list; without it those two sections stay
 * local and sync reports honestly, other sections unaffected.
 */
export const CURRENT_SYNC_SCHEMA_VERSION = 4;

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
): SectionPayload {
  const a = normalizePayload(section, local ?? emptyPayload(section));
  const b = normalizePayload(section, remote ?? emptyPayload(section));
  const schemaVersion = Math.max(
    CURRENT_SYNC_SCHEMA_VERSION,
    syncVersionOf(a),
    syncVersionOf(b),
  );

  if (!isArraySection(section)) {
    const aTime = a.valueUpdatedAt ? Date.parse(a.valueUpdatedAt) : 0;
    const bTime = b.valueUpdatedAt ? Date.parse(b.valueUpdatedAt) : 0;
    let winner: SectionPayload;
    if (aTime !== bTime) winner = aTime > bTime ? a : b;
    else if (a.value === undefined && b.value !== undefined) winner = b;
    else if (b.value === undefined && a.value !== undefined) winner = a;
    else winner = canonicalJson(a.value) >= canonicalJson(b.value) ? a : b;
    return { schemaVersion, value: winner.value, valueUpdatedAt: winner.valueUpdatedAt };
  }

  const tombstones: Record<string, string> = {};
  for (const source of [a.tombstones ?? {}, b.tombstones ?? {}]) {
    for (const [id, stamp] of Object.entries(source)) {
      tombstones[id] = laterIso(tombstones[id], stamp) as string;
    }
  }

  type Candidate = { item: unknown; stamp: string; explicitMeta?: string };
  const byId = new Map<string, Candidate[]>();
  for (const side of [a, b]) {
    for (const item of side.items ?? []) {
      const id = itemIdFor(section, item);
      if (!id) continue;
      const explicitMeta = side.meta?.[id];
      const stamp = laterIso(explicitMeta, fallbackTimestamp(item)) as string;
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

export function mergeSectionMaps(local: SectionMap, remote: SectionMap): SectionMap {
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    out[section] = mergeSection(section, local[section], remote[section]);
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
): SectionMap {
  const out: SectionMap = {};
  for (const section of WORKSPACE_SECTIONS) {
    const prev = prevSnapshot?.[section];
    if (!isArraySection(section)) {
      const value = nextData[section as keyof WorkspaceData];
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
    for (const id of Object.keys(prevHashes)) {
      if (!seen.has(id)) tombstones[id] = laterIso(tombstones[id], now) as string;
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
  if (section === "academicSettings" && !payload.valueUpdatedAt) {
    return canonicalJson(payload.value) === canonicalJson(DEFAULT_ACADEMIC_SETTINGS);
  }
  return false;
}
