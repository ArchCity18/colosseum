"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Check, CloudOff, RefreshCw, TriangleAlert } from "lucide-react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import {
  WORKSPACE_EVENT,
  activeWorkspaceUserId,
  consumeIntentionalWorkspaceClear,
  discardWorkspaceRecovery,
  readWorkspace,
  setActiveWorkspaceUser,
  workspaceCorruption,
  workspaceStorageKeyFor,
  writeWorkspace,
} from "@/lib/local-workspace";
import {
  CURRENT_SYNC_SCHEMA_VERSION,
  MAX_CLOCK_SKEW_MS,
  WORKSPACE_SECTIONS,
  assessMassDeletion,
  canonicalJson,
  exceedsSectionLimit,
  isEmptySectionPayload,
  isWorkspaceSection,
  joinWorkspace,
  mergeSection,
  nextStampMs,
  normalizePayload,
  partitionSectionsByVersion,
  payloadsEqual,
  sanitizePersistedSyncState,
  sectionChanged,
  sectionPayloadBytes,
  sectionsEditedSince,
  sectionSizeReport,
  serverOffsetFrom,
  splitWorkspace,
  stampChanges,
  syncStateKeyFor,
  syncVersionOf,
  toSnapshotMap,
  toSnapshotPayload,
  type PersistedSyncState,
  type SectionGenerations,
  type SectionMap,
  type SectionPayload,
  type SectionSize,
  type WorkspaceSection,
} from "@/lib/workspace-sync";

export type WorkspaceSyncStatus =
  | "idle"
  | "syncing"
  | "synced"
  | "offline"
  | "error"
  | "unavailable"
  // A section was written by a newer version of Colosseum than this
  // client understands: it is read-only here (not merged, not pushed
  // over) until the app is updated. Other sections still sync.
  | "update-required"
  // Local data failed validation or collapsed suddenly: affected
  // sections are quarantined (never pushed/tombstoned) until the
  // account copy restores them or the student confirms deletion.
  | "recovery-needed";

type SyncContextValue = {
  status: WorkspaceSyncStatus;
  lastSyncedAt: string | null;
  /** Sections held read-only because they use a newer sync schema. */
  readOnlySections: WorkspaceSection[];
  /** Sections quarantined pending recovery/confirmation. */
  quarantinedSections: WorkspaceSection[];
  /** Human-readable current sync issue, if any (size, storage, recovery). */
  syncIssue: string | null;
  /** Per-section size vs the 8 MiB ceiling, largest first. */
  sectionSizes: SectionSize[];
  retry: () => void;
  /** Force a full pull-merge restore from the account copy. */
  restoreFromAccount: () => void;
  /** Student confirmed: the collapsed local state is a real deletion. */
  confirmMassDeletion: () => void;
};

const SyncContext = createContext<SyncContextValue>({
  status: "idle",
  lastSyncedAt: null,
  readOnlySections: [],
  quarantinedSections: [],
  syncIssue: null,
  sectionSizes: [],
  retry: () => undefined,
  restoreFromAccount: () => undefined,
  confirmMassDeletion: () => undefined,
});

export function useWorkspaceSync(): SyncContextValue {
  return useContext(SyncContext);
}

/**
 * Best-effort flush registered by the provider, called by the shell
 * before sign-out so the last edits reach the account. The caller
 * races it against a timeout; sign-out never blocks forever on sync.
 */
let flushHandler: (() => Promise<boolean>) | null = null;
/** Resolves true when no dirty sections remain (safe to clear local copies). */
export function flushWorkspaceSync(): Promise<boolean> {
  return flushHandler ? flushHandler().catch(() => false) : Promise.resolve(true);
}

const DEVICE_KEY = "colosseum.workspace-sync.device.v1";
const PUSH_DEBOUNCE_MS = 1500;
const PULL_INTERVAL_MS = 60_000;
const MAX_CONFLICT_RETRIES = 3;

function deviceId(): string {
  try {
    const existing = window.localStorage.getItem(DEVICE_KEY);
    if (existing) return existing;
    const created =
      globalThis.crypto?.randomUUID?.() ??
      `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.localStorage.setItem(DEVICE_KEY, created);
    return created;
  } catch {
    return "unknown-device";
  }
}

function loadPersisted(userId: string): PersistedSyncState | null {
  try {
    const raw = window.localStorage.getItem(syncStateKeyFor(userId));
    if (!raw) return null;
    // Corrupt queue state degrades to null: re-baseline + union
    // merge, which can upload but never delete.
    return sanitizePersistedSyncState(JSON.parse(raw));
  } catch {
    return null;
  }
}

type SyncFailure = { kind: "unavailable" | "offline" | "error"; message: string };

function classifyError(error: { code?: string; message?: string } | null): SyncFailure {
  const message = error?.message ?? "Sync failed";
  const code = error?.code ?? "";
  // Migration 0018 not applied yet: table or RPC missing from the
  // schema cache. Local data is untouched; say so honestly.
  if (
    code === "42P01" ||
    code === "PGRST202" ||
    code === "PGRST205" ||
    /workspace_sections|push_workspace_section|schema cache|Unknown workspace section/i.test(message)
  ) {
    return { kind: "unavailable", message };
  }
  if (!navigator.onLine || /fetch|network|load failed/i.test(message)) {
    return { kind: "offline", message };
  }
  return { kind: "error", message };
}

/**
 * The sync engine. Local storage stays the working copy (offline
 * study reads it directly); this provider keeps it converged with the
 * account copy in public.workspace_sections:
 *
 * - On sign-in: pull section revisions, fetch only sections whose
 *   revision moved, merge them item-by-item with local, write the
 *   merge back locally (echo-suppressed), and push whatever the
 *   server is missing through the compare-and-swap RPC. First login
 *   therefore uploads the local workspace, and an empty server can
 *   never overwrite richer local data (union merge).
 * - On local edits: stamp changed items at edit time, persist the
 *   dirty-section queue, push after a 1.5s debounce. Offline, the
 *   queue simply stays persisted and the pill says so.
 * - On focus, visibility return, reconnect, a 60s interval and
 *   realtime row changes from other devices: pull again.
 * - A CAS conflict (another device pushed first) re-pulls, re-merges
 *   and retries, up to 3 times, instead of overwriting.
 * - If migration 0018 has not been applied, status is "unavailable"
 *   and everything keeps working locally.
 * - Schema versioning (0022): a section written by a newer client
 *   than this one understands is read-only here -- never merged
 *   into local, never pushed over, local edits stay queued -- while
 *   other sections sync normally and the pill says an update is
 *   needed. Works before 0022 too, via the version inside the
 *   payload; the column/RPC form is used when available.
 */
export function WorkspaceSyncProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<WorkspaceSyncStatus>("idle");
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [readOnlySections, setReadOnlySections] = useState<WorkspaceSection[]>([]);
  const [quarantinedSections, setQuarantinedSections] = useState<WorkspaceSection[]>([]);
  const [syncIssue, setSyncIssue] = useState<string | null>(null);
  const [sectionSizes, setSectionSizes] = useState<SectionSize[]>([]);
  const retryRef = useRef<() => void>(() => undefined);
  const restoreRef = useRef<() => void>(() => undefined);
  const confirmDeletionRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    const supabaseClient = createClient();
    if (!supabaseClient) return;
    const supabase = supabaseClient;
    const ownDeviceId = deviceId();

    let disposed = false;
    let userId: string | null = null;
    let snapshot: SectionMap = {};
    let revisions: Partial<Record<WorkspaceSection, number>> = {};
    let dirty = new Set<WorkspaceSection>();
    let lastSynced: string | null = null;
    let syncing: Promise<void> | null = null;
    let rerunRequested = false;
    let suppressEcho = false;
    let debounceTimer: number | undefined;
    let realtimeTimer: number | undefined;
    let channel: RealtimeChannel | null = null;
    let lastSyncStartedAt = 0;
    let readOnly = new Set<WorkspaceSection>();
    let quarantined = new Set<WorkspaceSection>();
    let serverOffsetMs = 0;
    let lastStampMs = 0;
    let allowMassDeletionOnce = false;
    // Stage E: per-section edit generations (see workspace-sync).
    let generations: SectionGenerations = {};
    // null = unknown yet; false once the 5-argument push RPC (0022)
    // is found missing, so we stop asking for it every push.
    let versionedPushRpc: boolean | null = null;

    const updateStatus = (next: WorkspaceSyncStatus) => {
      if (!disposed) setStatus(next);
    };

    const persist = (): boolean => {
      if (!userId) return false;
      const state: PersistedSyncState = {
        pending: dirty.size > 0,
        dirty: [...dirty],
        revisions,
        snapshot,
        lastSyncedAt: lastSynced,
        readOnly: [...readOnly],
        quarantined: [...quarantined],
        serverOffsetMs,
        lastStampMs,
      };
      try {
        window.localStorage.setItem(syncStateKeyFor(userId), JSON.stringify(state));
        return true;
      } catch {
        // Storage full: the dirty queue would not survive a reload.
        // Surface it instead of silently losing offline edits.
        if (!disposed) {
          setSyncIssue(
            "Browser storage is full, so queued sync changes may not survive closing the app. Free up space, then retry sync.",
          );
        }
        return false;
      }
    };

    /** Server-corrected monotonic stamp (bounded LWW, Stage 4). */
    const stampNow = (): string => {
      lastStampMs = nextStampMs(Date.now(), serverOffsetMs, lastStampMs);
      return new Date(lastStampMs).toISOString();
    };
    /** Corrected "now" for merge clamping/GC decisions. */
    const correctedNowMs = (): number => Date.now() + serverOffsetMs;

    const publishQuarantine = () => {
      if (!disposed) setQuarantinedSections([...quarantined]);
    };

    /**
     * Record a local edit the moment it happens: stamp changed items
     * with the edit time (not the later push time, so an offline edit
     * does not outrank a newer edit from another device), fold the
     * stamps/hashes into the persisted snapshot, and queue the
     * sections as dirty until a push confirms them.
     */
    const recordLocalChange = () => {
      if (!userId || suppressEcho) return;
      if (activeWorkspaceUserId() !== userId) return;
      const localData = readWorkspace();
      // Corruption first: sections that failed validation (or all
      // sections when the whole copy was unreadable) are quarantined
      // before any stamp can turn the collapse into tombstones.
      const corruption = workspaceCorruption(userId);
      if (corruption) {
        const affected = corruption.sections.filter(isWorkspaceSection);
        for (const section of affected.length > 0 ? affected : WORKSPACE_SECTIONS) {
          quarantined.add(section);
          dirty.add(section);
        }
        publishQuarantine();
        if (!disposed) {
          setSyncIssue(
            "Some study data on this device could not be read, so sync is holding it instead of deleting your account copy. Restore from your account or export the recovery copy in Settings.",
          );
        }
        updateStatus("recovery-needed");
      }
      const intentionalClear = consumeIntentionalWorkspaceClear(userId);
      if (intentionalClear) allowMassDeletionOnce = true;
      const massDeletion = allowMassDeletionOnce
        ? []
        : assessMassDeletion(snapshot, localData);
      for (const entry of massDeletion) {
        quarantined.add(entry.section);
        dirty.add(entry.section);
      }
      if (massDeletion.length > 0) {
        publishQuarantine();
        if (!disposed) {
          setSyncIssue(
            `Your ${massDeletion.map((entry) => entry.section).join(", ")} suddenly shrank on this device, so sync is holding the change instead of deleting it everywhere. Restore from your account, or confirm the deletion in Settings.`,
          );
        }
        updateStatus("recovery-needed");
      }
      const stamped = stampChanges(snapshot, localData, stampNow(), {
        allowMassDeletion: allowMassDeletionOnce,
        holdSections: allowMassDeletionOnce ? undefined : quarantined,
      });
      let changed = false;
      for (const section of WORKSPACE_SECTIONS) {
        // Quarantined sections keep their pre-collapse snapshot
        // baseline: updating it would erase the evidence the guard
        // and the restore merge rely on.
        if (quarantined.has(section) && !allowMassDeletionOnce) continue;
        const payload = stamped[section] as SectionPayload;
        if (sectionChanged(section, snapshot[section], payload)) {
          dirty.add(section);
          generations[section] = (generations[section] ?? 0) + 1;
          snapshot[section] = toSnapshotPayload(section, payload);
          changed = true;
        }
      }
      if (changed || massDeletion.length > 0 || corruption) {
        persist();
        if (!navigator.onLine && quarantined.size === 0) updateStatus("offline");
      }
    };

    const schedulePush = () => {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => void syncNow(), PUSH_DEBOUNCE_MS);
    };

    async function syncOnce(): Promise<"ok" | "conflict"> {
      if (!userId) return "ok";
      const currentUser = userId;
      if (!navigator.onLine) {
        updateStatus("offline");
        return "ok";
      }
      updateStatus("syncing");
      lastSyncStartedAt = Date.now();

      // Light index pull first: revisions (and schema versions, when
      // migration 0022 is applied) only, so a 60s interval does not
      // re-download every deck and chapter.
      type IndexRow = { section: string; revision: number; schema_version?: number; updated_at?: string };
      let index = await supabase
        .from("workspace_sections")
        .select("section, revision, schema_version, updated_at")
        .eq("user_id", currentUser) as {
          data: IndexRow[] | null;
          error: { code?: string; message?: string } | null;
        };
      let hasVersionColumn = true;
      if (
        index.error &&
        (index.error.code === "42703" ||
          index.error.code === "PGRST204" ||
          /schema_version/i.test(index.error.message ?? ""))
      ) {
        // Pre-0022: fall back to revisions only; payload-carried
        // versions still protect changed sections below.
        hasVersionColumn = false;
        index = await supabase
          .from("workspace_sections")
          .select("section, revision, updated_at")
          .eq("user_id", currentUser) as typeof index;
      }
      if (index.error) throw classifyError(index.error);
      // Account switched (or signed out) mid-sync: abandon this run
      // rather than writing one account's merge into another's
      // workspace. The new account's sync is already queued.
      if (userId !== currentUser) return "ok";
      const remoteRevisions = new Map<WorkspaceSection, number>();
      const remoteVersions: Partial<Record<WorkspaceSection, number>> = {};
      for (const row of index.data ?? []) {
        if (!isWorkspaceSection(row.section)) continue;
        remoteRevisions.set(row.section, Number(row.revision) || 0);
        if (hasVersionColumn) {
          remoteVersions[row.section] = syncVersionOf(
            (row as { schema_version?: unknown }).schema_version,
          );
        } else if (readOnly.has(row.section)) {
          // Remembered from a payload we saw earlier; keep holding it
          // read-only until a fetch proves otherwise.
          remoteVersions[row.section] = CURRENT_SYNC_SCHEMA_VERSION + 1;
        }
      }

      // Clock correction, pre-0027 form: a section updated_at ahead
      // of this device's clock proves the device is behind by at
      // least that much. (0027's push response gives exact server
      // time; an old updated_at proves nothing and is ignored.)
      for (const row of index.data ?? []) {
        const updatedMs = row.updated_at ? Date.parse(row.updated_at) : NaN;
        if (Number.isFinite(updatedMs) && updatedMs > Date.now() + MAX_CLOCK_SKEW_MS) {
          serverOffsetMs = Math.max(serverOffsetMs, updatedMs - Date.now());
        }
      }

      const remoteChanged = WORKSPACE_SECTIONS.filter(
        (section) => (remoteRevisions.get(section) ?? 0) !== (revisions[section] ?? 0),
      );
      const remotePayloads = new Map<WorkspaceSection, SectionPayload>();
      const toFetch = WORKSPACE_SECTIONS.filter(
        (section) =>
          remoteRevisions.has(section) &&
          (remoteChanged.includes(section) || quarantined.has(section)),
      );
      if (toFetch.length > 0) {
        const fetched = await supabase
          .from("workspace_sections")
          .select(hasVersionColumn ? "section, data, revision, schema_version" : "section, data, revision")
          .eq("user_id", currentUser)
          .in("section", toFetch) as {
            data: { section: string; data: unknown; revision: number; schema_version?: number }[] | null;
            error: { code?: string; message?: string } | null;
          };
        if (fetched.error) throw classifyError(fetched.error);
        if (userId !== currentUser) return "ok";
        for (const row of fetched.data ?? []) {
          if (isWorkspaceSection(row.section)) {
            remotePayloads.set(row.section, normalizePayload(row.section, row.data));
            remoteRevisions.set(row.section, Number(row.revision) || 0);
            // Column and payload should agree; trust the newer claim.
            remoteVersions[row.section] = Math.max(
              remoteVersions[row.section] ?? 0,
              syncVersionOf(row.data),
              hasVersionColumn
                ? syncVersionOf((row as { schema_version?: unknown }).schema_version)
                : 0,
            );
          }
        }
      }

      // Newer-schema sections are read-only: not merged into local,
      // not pushed over, edits stay queued. Everything else syncs.
      const { readOnly: readOnlyNow } = partitionSectionsByVersion(remoteVersions);
      readOnly = new Set(readOnlyNow);
      if (!disposed) setReadOnlySections(readOnlyNow);
      const writableChanged = remoteChanged.filter((section) => !readOnly.has(section));

      const localData = readWorkspace();
      // Corruption may have appeared without a workspace event
      // (another tab, storage edit): quarantine before stamping so
      // collapsed value sections are held, never stamped fresh.
      const corruptionNow = workspaceCorruption(currentUser);
      if (corruptionNow && !allowMassDeletionOnce) {
        const affected = corruptionNow.sections.filter(isWorkspaceSection);
        for (const section of affected.length > 0 ? affected : WORKSPACE_SECTIONS) {
          quarantined.add(section);
        }
        publishQuarantine();
      }
      // Capture edit generations at the moment local data is read:
      // anything edited after this point is not in this run.
      const capturedGenerations: SectionGenerations = { ...generations };
      const stamped = stampChanges(snapshot, localData, stampNow(), {
        allowMassDeletion: allowMassDeletionOnce,
        holdSections: allowMassDeletionOnce ? undefined : quarantined,
      });
      const merged: SectionMap = { ...stamped };
      const mergeSections = WORKSPACE_SECTIONS.filter(
        (section) =>
          !readOnly.has(section) &&
          (writableChanged.includes(section) || remotePayloads.has(section)),
      );
      for (const section of mergeSections) {
        merged[section] = mergeSection(
          section, stamped[section], remotePayloads.get(section), correctedNowMs(),
        );
      }
      // Quarantine restore: union merge with an existing account row
      // is the recovery -- the account copy wins back everything the
      // collapsed local copy lost, with no tombstones minted. A
      // section with no account row stays quarantined for the
      // student's explicit confirm/export decision in Settings.
      if (quarantined.size > 0 && !allowMassDeletionOnce) {
        for (const section of [...quarantined]) {
          if (remotePayloads.has(section) && !readOnly.has(section)) {
            quarantined.delete(section);
          }
        }
        publishQuarantine();
      }

      // Write the merge back locally without echoing into a push loop.
      // If storage is full, stop before pushing: pushing a merge the
      // device could not keep would make the stale local copy look
      // like fresh edits on the next sync.
      if (mergeSections.length > 0 || workspaceCorruption(currentUser)) {
        if (userId !== currentUser) return "ok";
        const joined = joinWorkspace(merged);
        if (canonicalJson(joined) !== canonicalJson(localData)) {
          suppressEcho = true;
          const written = writeWorkspace(joined);
          suppressEcho = false;
          if (!written) {
            throw { kind: "error", message: "Browser storage is full" } satisfies SyncFailure;
          }
        }
      }

      let failure: SyncFailure | null = null;
      for (const section of WORKSPACE_SECTIONS) {
        if (readOnly.has(section)) continue;
        // Quarantined sections are never pushed: pushing the
        // collapsed payload is exactly the account wipe Stage 4
        // exists to prevent. They stay dirty until restored or
        // confirmed by the student.
        if (quarantined.has(section) && !allowMassDeletionOnce) continue;
        if (userId !== currentUser) return "ok";
        const payload = merged[section] as SectionPayload;
        const remoteRevision = remoteRevisions.get(section) ?? 0;
        const isRemoteChanged = remoteChanged.includes(section);
        const candidate =
          (isRemoteChanged && !payloadsEqual(section, payload, remotePayloads.get(section))) ||
          (!isRemoteChanged && dirty.has(section)) ||
          (remoteRevision === 0 && !isEmptySectionPayload(section, payload));
        if (!candidate) {
          revisions[section] = remoteRevision;
          if (isRemoteChanged) dirty.delete(section);
          continue;
        }
        if (!remoteRevisions.has(section) && isEmptySectionPayload(section, payload)) {
          revisions[section] = 0;
          dirty.delete(section);
          continue;
        }
        if (exceedsSectionLimit(payload)) {
          // Retrying can never fix this; keep the section dirty and
          // report the exact size while other sections still sync.
          const mib = (sectionPayloadBytes(payload) / (1024 * 1024)).toFixed(1);
          failure = {
            kind: "error",
            message: `Your ${section} section is ${mib} MiB, over the 8 MiB sync limit, so it is saved on this device only. Remove large items (for example document text) to sync it again.`,
          };
          continue;
        }
        let pushed = versionedPushRpc === false
          ? await supabase.rpc("push_workspace_section", {
              p_section: section,
              p_data: payload,
              p_expected_revision: remoteRevision,
              p_device_id: ownDeviceId,
            })
          : await supabase.rpc("push_workspace_section", {
              p_section: section,
              p_data: payload,
              p_expected_revision: remoteRevision,
              p_device_id: ownDeviceId,
              p_schema_version: syncVersionOf(payload),
            });
        if (
          pushed.error &&
          versionedPushRpc !== false &&
          (pushed.error.code === "PGRST202" || pushed.error.code === "42883")
        ) {
          // Pre-0022 database: the 4-argument form still works, and
          // the payload itself carries the version.
          versionedPushRpc = false;
          pushed = await supabase.rpc("push_workspace_section", {
            p_section: section,
            p_data: payload,
            p_expected_revision: remoteRevision,
            p_device_id: ownDeviceId,
          });
        } else if (!pushed.error) {
          versionedPushRpc = true;
        }
        if (pushed.error) throw classifyError(pushed.error);
        if (userId !== currentUser) return "ok";
        const result = pushed.data as {
          ok?: boolean;
          conflict?: boolean;
          version_conflict?: boolean;
          revision?: number;
          server_time?: string;
        } | null;
        // Exact server time (migration 0027) corrects this device's
        // stamp clock; absent pre-migration, offset stays as learned.
        const learnedOffset = serverOffsetFrom(result?.server_time, Date.now());
        if (learnedOffset !== null) serverOffsetMs = learnedOffset;
        if (result?.version_conflict) {
          // Upgraded past this client between pull and push: hold it
          // read-only instead of retrying a conflict we cannot win.
          readOnly.add(section);
          if (!disposed) setReadOnlySections([...readOnly]);
          continue;
        }
        if (result?.ok) {
          revisions[section] = Number(result.revision) || remoteRevision + 1;
          dirty.delete(section);
        } else {
          // Another device pushed first. Persist what did land, then
          // let the caller re-pull, re-merge and retry.
          persist();
          return "conflict";
        }
      }

      const nextSnapshot = toSnapshotMap(merged);
      // Quarantined sections keep their pre-collapse baseline.
      for (const section of quarantined) {
        if (snapshot[section]) nextSnapshot[section] = snapshot[section];
        else delete nextSnapshot[section];
      }
      // Stage E edit-during-push: sections edited while this run
      // was in flight keep their dirty flag, their edit-time
      // snapshot baseline, and queue a rerun. Without this the run
      // cleared dirty and overwrote the snapshot with the pre-edit
      // merge, and the edit silently never synced.
      const editedDuringSync = sectionsEditedSince(capturedGenerations, generations)
        .filter((section) => !readOnly.has(section));
      for (const section of editedDuringSync) {
        dirty.add(section);
        if (snapshot[section]) nextSnapshot[section] = snapshot[section];
      }
      if (editedDuringSync.length > 0) rerunRequested = true;
      snapshot = nextSnapshot;
      lastSynced = new Date().toISOString();
      if (!disposed) {
        setLastSyncedAt(lastSynced);
        const sizes = sectionSizeReport(merged);
        setSectionSizes(sizes);
        const largest = sizes[0];
        if (quarantined.size === 0 && !failure) {
          setSyncIssue(
            largest && largest.level !== "ok" && largest.level !== "over"
              ? `Your ${largest.section} section is ${(largest.bytes / (1024 * 1024)).toFixed(1)} MiB of the 8 MiB sync limit. It still syncs, but removing large items keeps it safely under the limit.`
              : null,
          );
        } else if (failure) {
          setSyncIssue(failure.message);
        }
      }
      persist();
      if (failure) throw failure;
      allowMassDeletionOnce = false;
      updateStatus(
        quarantined.size > 0
          ? "recovery-needed"
          : !navigator.onLine
            ? "offline"
            : readOnly.size > 0
              ? "update-required"
              : editedDuringSync.length > 0
                ? "syncing"
                : "synced",
      );
      return "ok";
    }

    async function syncNow(): Promise<void> {
      if (!userId) return;
      if (syncing) {
        rerunRequested = true;
        return syncing;
      }
      syncing = (async () => {
        try {
          for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
            const outcome = await syncOnce();
            if (outcome === "ok") return;
            if (attempt === MAX_CONFLICT_RETRIES) {
              updateStatus("error");
              return;
            }
          }
        } catch (error) {
          const failure = error as SyncFailure;
          if (failure?.kind === "unavailable") updateStatus("unavailable");
          else if (failure?.kind === "offline" || !navigator.onLine) updateStatus("offline");
          else updateStatus("error");
          persist();
        } finally {
          syncing = null;
          if (rerunRequested && !disposed) {
            rerunRequested = false;
            void syncNow();
          }
        }
      })();
      return syncing;
    }

    const pullIfStale = () => {
      if (!userId || !navigator.onLine) return;
      if (dirty.size === 0 && Date.now() - lastSyncStartedAt < 5000) return;
      void syncNow();
    };

    const subscribeRealtime = (forUser: string) => {
      if (channel) {
        void supabase.removeChannel(channel);
        channel = null;
      }
      channel = supabase
        .channel(`workspace-sync-${forUser}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "workspace_sections",
            filter: `user_id=eq.${forUser}`,
          },
          (payload) => {
            const row = payload.new as { device_id?: string } | null;
            if (row?.device_id === ownDeviceId) return;
            window.clearTimeout(realtimeTimer);
            realtimeTimer = window.setTimeout(() => void syncNow(), 300);
          },
        )
        .subscribe();
    };

    const initUser = (nextUserId: string) => {
      if (userId === nextUserId) return;
      userId = nextUserId;
      setActiveWorkspaceUser(nextUserId);
      // Account-switch isolation: every piece of in-memory sync
      // state resets before the new account's persisted state loads,
      // so no queue, snapshot, quarantine or issue can leak across.
      quarantined = new Set();
      serverOffsetMs = 0;
      lastStampMs = 0;
      allowMassDeletionOnce = false;
      rerunRequested = false;
      generations = {};
      lastSyncStartedAt = 0;
      if (!disposed) {
        setSyncIssue(null);
        setSectionSizes([]);
        setQuarantinedSections([]);
      }
      const persisted = loadPersisted(nextUserId);
      if (persisted) {
        snapshot = persisted.snapshot;
        revisions = persisted.revisions;
        dirty = new Set(persisted.dirty);
        lastSynced = persisted.lastSyncedAt;
        readOnly = new Set(persisted.readOnly);
        quarantined = new Set(persisted.quarantined);
        serverOffsetMs = persisted.serverOffsetMs;
        lastStampMs = persisted.lastStampMs;
      } else {
        // First sync on this device: baseline is the current local
        // workspace, so pre-existing items keep their own timestamps
        // and only edits from now on get fresh stamps. The first
        // pull-merge then uploads what the server is missing.
        snapshot = toSnapshotMap(splitWorkspace(readWorkspace()));
        revisions = {};
        dirty = new Set();
        lastSynced = null;
        readOnly = new Set();
        quarantined = new Set();
        persist();
      }
      if (!disposed) {
        setLastSyncedAt(lastSynced);
        setReadOnlySections([...readOnly]);
        setQuarantinedSections([...quarantined]);
      }
      // Catch edits made before the session resolved (or in another
      // tab while this one was signed out) against the snapshot.
      recordLocalChange();
      subscribeRealtime(nextUserId);
      updateStatus(navigator.onLine ? "syncing" : "offline");
      void syncNow();
    };

    const clearUser = () => {
      userId = null;
      snapshot = {};
      revisions = {};
      dirty = new Set();
      readOnly = new Set();
      quarantined = new Set();
      serverOffsetMs = 0;
      lastStampMs = 0;
      allowMassDeletionOnce = false;
      rerunRequested = false;
      generations = {};
      lastSynced = null;
      window.clearTimeout(debounceTimer);
      window.clearTimeout(realtimeTimer);
      if (!disposed) {
        setReadOnlySections([]);
        setQuarantinedSections([]);
        setSyncIssue(null);
        setSectionSizes([]);
        setLastSyncedAt(null);
      }
      if (channel) {
        void supabase.removeChannel(channel);
        channel = null;
      }
      updateStatus("idle");
    };

    retryRef.current = () => void syncNow();
    restoreRef.current = () => {
      if (!userId) return;
      // Forget known revisions so every account section is fetched
      // and union-merged back over the collapsed local copy.
      revisions = {};
      persist();
      void syncNow();
    };
    confirmDeletionRef.current = () => {
      if (!userId) return;
      // The student confirmed the deletion is real: lift quarantine,
      // discard the recovery copy, and let one stamp/push cycle mint
      // the tombstones the guard was holding back.
      allowMassDeletionOnce = true;
      quarantined = new Set();
      publishQuarantine();
      discardWorkspaceRecovery(userId);
      if (!disposed) setSyncIssue(null);
      recordLocalChange();
      persist();
      void syncNow();
    };
    flushHandler = async () => {
      if (userId && dirty.size > 0) await syncNow();
      return dirty.size === 0;
    };

    supabase.auth.getSession().then(({ data }) => {
      if (disposed) return;
      if (data.session?.user) initUser(data.session.user.id);
      else if (!navigator.onLine) {
        // Offline with a known local owner: queue edits against that
        // account and sync when the session/network returns.
        const owner = activeWorkspaceUserId();
        if (owner) initUser(owner);
      }
    }).catch(() => undefined);

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (session?.user) {
        window.setTimeout(() => { if (!disposed) initUser(session.user.id); }, 0);
      } else if (event === "SIGNED_OUT") {
        clearUser();
      }
    });

    const onWorkspaceEvent = () => {
      recordLocalChange();
      if (userId && dirty.size > 0) schedulePush();
    };
    const onStorage = (event: StorageEvent) => {
      // Another tab edited THIS account's workspace. Other accounts'
      // keys are ignored outright -- no cross-account reads, even
      // transiently, on a shared browser.
      if (userId && event.key === workspaceStorageKeyFor(userId)) onWorkspaceEvent();
    };
    const onFocus = () => pullIfStale();
    const onVisibility = () => {
      if (document.visibilityState === "visible") pullIfStale();
    };
    const onOnline = () => void syncNow();
    const onOffline = () => {
      if (userId) updateStatus("offline");
    };
    window.addEventListener(WORKSPACE_EVENT, onWorkspaceEvent);
    window.addEventListener("storage", onStorage);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") pullIfStale();
    }, PULL_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearTimeout(debounceTimer);
      window.clearTimeout(realtimeTimer);
      window.clearInterval(interval);
      window.removeEventListener(WORKSPACE_EVENT, onWorkspaceEvent);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      subscription.unsubscribe();
      if (channel) void supabase.removeChannel(channel);
      flushHandler = null;
    };
  }, []);

  return (
    <SyncContext.Provider
      value={{
        status,
        lastSyncedAt,
        readOnlySections,
        quarantinedSections,
        syncIssue,
        sectionSizes,
        retry: () => retryRef.current(),
        restoreFromAccount: () => restoreRef.current(),
        confirmMassDeletion: () => confirmDeletionRef.current(),
      }}
    >
      {children}
    </SyncContext.Provider>
  );
}

const PILL_LABELS: Record<
  Exclude<WorkspaceSyncStatus, "idle">,
  { full: string; short: string }
> = {
  synced: { full: "Synced", short: "Synced" },
  syncing: { full: "Syncing…", short: "Syncing…" },
  offline: { full: "Offline — changes will sync", short: "Offline" },
  error: { full: "Sync issue — retry", short: "Retry sync" },
  unavailable: { full: "Sync unavailable — apply update", short: "Sync off" },
  "update-required": { full: "Update needed to sync everything", short: "Update needed" },
  "recovery-needed": { full: "Sync held — recovery needed", short: "Recovery needed" },
};

/** Sync status pill for the app shell topbar. Hidden when signed out. */
export function SyncStatusPill() {
  const { status, lastSyncedAt, retry, syncIssue, sectionSizes } = useWorkspaceSync();
  if (status === "idle") return null;
  const largest = sectionSizes[0];
  const sizeWarning =
    status === "synced" && largest && largest.level !== "ok";
  const label = sizeWarning
    ? { full: `Synced — ${largest.section} nearly full`, short: "Nearly full" }
    : PILL_LABELS[status];
  const icon =
    status === "synced" ? <Check size={13} aria-hidden />
    : status === "syncing" ? <RefreshCw size={13} aria-hidden className="sync-pill-spin" />
    : status === "offline" ? <CloudOff size={13} aria-hidden />
    : <TriangleAlert size={13} aria-hidden />;
  const title =
    status === "synced" && lastSyncedAt
      ? `Your workspace is synced to your account. Last synced ${new Date(lastSyncedAt).toLocaleTimeString()}.`
      : status === "offline"
        ? "You are offline. Changes are saved on this device and will sync to your account when you reconnect."
        : status === "update-required"
          ? "Some of your workspace was saved by a newer version of Colosseum, so this device is keeping it read-only until the app updates. Everything else still syncs, and your work here is saved on this device."
          : status === "unavailable"
          ? "Cross-device sync is not switched on yet. Your work is still saved on this device."
          : status === "recovery-needed"
            ? syncIssue ??
              "Some study data on this device could not be read, so sync is holding it instead of deleting your account copy. Open Settings to restore or export a recovery copy."
            : status === "error"
              ? syncIssue ?? "Sync hit a problem. Your work is saved on this device; tap to retry."
              : sizeWarning
                ? syncIssue ??
                  `Your ${largest.section} section is close to the 8 MiB sync limit. Open Settings to see section sizes.`
                : "Syncing your workspace to your account…";
  const content = (
    <>
      {icon}
      <span className="sync-pill-full">{label.full}</span>
      <span className="sync-pill-short">{label.short}</span>
    </>
  );
  if (
    status === "error" || status === "unavailable" ||
    status === "update-required" || status === "recovery-needed" || sizeWarning
  ) {
    return (
      <button
        type="button"
        className={`sync-pill is-${sizeWarning ? "error" : status}`}
        onClick={retry}
        title={title}
        aria-label={`${label.full}. ${title}`}
      >
        {content}
      </button>
    );
  }
  return (
    <span className={`sync-pill is-${status}`} title={title} role="status" aria-label={title}>
      {content}
    </span>
  );
}
