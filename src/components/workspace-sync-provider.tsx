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
  readWorkspace,
  setActiveWorkspaceUser,
  writeWorkspace,
} from "@/lib/local-workspace";
import {
  CURRENT_SYNC_SCHEMA_VERSION,
  WORKSPACE_SECTIONS,
  canonicalJson,
  exceedsSectionLimit,
  isEmptySectionPayload,
  isWorkspaceSection,
  joinWorkspace,
  mergeSection,
  normalizePayload,
  partitionSectionsByVersion,
  payloadsEqual,
  sectionChanged,
  splitWorkspace,
  stampChanges,
  syncVersionOf,
  toSnapshotMap,
  toSnapshotPayload,
  type SectionMap,
  type SectionPayload,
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
  | "update-required";

type SyncContextValue = {
  status: WorkspaceSyncStatus;
  lastSyncedAt: string | null;
  /** Sections held read-only because they use a newer sync schema. */
  readOnlySections: WorkspaceSection[];
  retry: () => void;
};

const SyncContext = createContext<SyncContextValue>({
  status: "idle",
  lastSyncedAt: null,
  readOnlySections: [],
  retry: () => undefined,
});

export function useWorkspaceSync(): SyncContextValue {
  return useContext(SyncContext);
}

/**
 * Best-effort flush registered by the provider, called by the shell
 * before sign-out so the last edits reach the account. The caller
 * races it against a timeout; sign-out never blocks forever on sync.
 */
let flushHandler: (() => Promise<void>) | null = null;
export function flushWorkspaceSync(): Promise<void> {
  return flushHandler ? flushHandler().catch(() => undefined) : Promise.resolve();
}

const DEVICE_KEY = "colosseum.workspace-sync.device.v1";
const STATE_PREFIX = "colosseum.workspace-sync.v1";
const PUSH_DEBOUNCE_MS = 1500;
const PULL_INTERVAL_MS = 60_000;
const MAX_CONFLICT_RETRIES = 3;

type PersistedSyncState = {
  pending: boolean;
  dirty: WorkspaceSection[];
  revisions: Partial<Record<WorkspaceSection, number>>;
  snapshot: SectionMap;
  lastSyncedAt: string | null;
  /** Sections last seen at a newer sync schema version (read-only). */
  readOnly: WorkspaceSection[];
};

function stateKeyFor(userId: string) {
  return `${STATE_PREFIX}.${encodeURIComponent(userId)}`;
}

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

/** Keep only well-formed stamps/hashes from a persisted snapshot. */
function sanitizeSnapshot(raw: unknown): SectionMap {
  const out: SectionMap = {};
  if (!raw || typeof raw !== "object") return out;
  for (const section of WORKSPACE_SECTIONS) {
    const payload = (raw as Record<string, unknown>)[section];
    if (!payload || typeof payload !== "object") continue;
    const record = payload as Record<string, unknown>;
    const stamps = (value: unknown): Record<string, string> => {
      const map: Record<string, string> = {};
      if (value && typeof value === "object") {
        for (const [key, stamp] of Object.entries(value as Record<string, unknown>)) {
          if (typeof stamp === "string") map[key] = stamp;
        }
      }
      return map;
    };
    if ("itemHashes" in record || "meta" in record || "tombstones" in record) {
      out[section] = {
        itemHashes: stamps(record.itemHashes),
        meta: stamps(record.meta),
        tombstones: stamps(record.tombstones),
      };
    } else {
      out[section] = {
        value: record.value,
        valueUpdatedAt: typeof record.valueUpdatedAt === "string" ? record.valueUpdatedAt : undefined,
      };
    }
  }
  return out;
}

function loadPersisted(userId: string): PersistedSyncState | null {
  try {
    const raw = window.localStorage.getItem(stateKeyFor(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const revisions: Partial<Record<WorkspaceSection, number>> = {};
    if (parsed.revisions && typeof parsed.revisions === "object") {
      for (const [section, revision] of Object.entries(parsed.revisions as Record<string, unknown>)) {
        if (isWorkspaceSection(section) && typeof revision === "number" && revision >= 0) {
          revisions[section] = revision;
        }
      }
    }
    return {
      pending: parsed.pending === true,
      dirty: Array.isArray(parsed.dirty)
        ? parsed.dirty.filter(isWorkspaceSection)
        : [],
      revisions,
      snapshot: sanitizeSnapshot(parsed.snapshot),
      lastSyncedAt: typeof parsed.lastSyncedAt === "string" ? parsed.lastSyncedAt : null,
      readOnly: Array.isArray(parsed.readOnly)
        ? parsed.readOnly.filter(isWorkspaceSection)
        : [],
    };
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
  const retryRef = useRef<() => void>(() => undefined);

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
    // null = unknown yet; false once the 5-argument push RPC (0022)
    // is found missing, so we stop asking for it every push.
    let versionedPushRpc: boolean | null = null;

    const updateStatus = (next: WorkspaceSyncStatus) => {
      if (!disposed) setStatus(next);
    };

    const persist = () => {
      if (!userId) return;
      const state: PersistedSyncState = {
        pending: dirty.size > 0,
        dirty: [...dirty],
        revisions,
        snapshot,
        lastSyncedAt: lastSynced,
        readOnly: [...readOnly],
      };
      try {
        window.localStorage.setItem(stateKeyFor(userId), JSON.stringify(state));
      } catch {
        // Storage full: sync still works this session; the queue just
        // will not survive a reload. The workspace write path already
        // surfaces storage-full to the student where it matters.
      }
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
      const stamped = stampChanges(snapshot, readWorkspace(), new Date().toISOString());
      let changed = false;
      for (const section of WORKSPACE_SECTIONS) {
        const payload = stamped[section] as SectionPayload;
        if (sectionChanged(section, snapshot[section], payload)) {
          dirty.add(section);
          snapshot[section] = toSnapshotPayload(section, payload);
          changed = true;
        }
      }
      if (changed) {
        persist();
        if (!navigator.onLine) updateStatus("offline");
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
      type IndexRow = { section: string; revision: number; schema_version?: number };
      let index = await supabase
        .from("workspace_sections")
        .select("section, revision, schema_version")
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
          .select("section, revision")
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

      const remoteChanged = WORKSPACE_SECTIONS.filter(
        (section) => (remoteRevisions.get(section) ?? 0) !== (revisions[section] ?? 0),
      );
      const remotePayloads = new Map<WorkspaceSection, SectionPayload>();
      const toFetch = remoteChanged.filter((section) => remoteRevisions.has(section));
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
      const stamped = stampChanges(snapshot, localData, new Date().toISOString());
      const merged: SectionMap = { ...stamped };
      for (const section of writableChanged) {
        merged[section] = mergeSection(section, stamped[section], remotePayloads.get(section));
      }

      // Write the merge back locally without echoing into a push loop.
      // If storage is full, stop before pushing: pushing a merge the
      // device could not keep would make the stale local copy look
      // like fresh edits on the next sync.
      if (writableChanged.length > 0) {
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
          // report a sync issue while other sections still sync.
          failure = { kind: "error", message: `Section ${section} is too large to sync` };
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
        } | null;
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

      snapshot = toSnapshotMap(merged);
      lastSynced = new Date().toISOString();
      if (!disposed) setLastSyncedAt(lastSynced);
      persist();
      if (failure) throw failure;
      updateStatus(
        !navigator.onLine ? "offline" : readOnly.size > 0 ? "update-required" : "synced",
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
      const persisted = loadPersisted(nextUserId);
      if (persisted) {
        snapshot = persisted.snapshot;
        revisions = persisted.revisions;
        dirty = new Set(persisted.dirty);
        lastSynced = persisted.lastSyncedAt;
        readOnly = new Set(persisted.readOnly);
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
        persist();
      }
      if (!disposed) {
        setLastSyncedAt(lastSynced);
        setReadOnlySections([...readOnly]);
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
      if (!disposed) setReadOnlySections([]);
      if (channel) {
        void supabase.removeChannel(channel);
        channel = null;
      }
      updateStatus("idle");
    };

    retryRef.current = () => void syncNow();
    flushHandler = async () => {
      if (userId && dirty.size > 0) await syncNow();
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
      // Another tab edited the same account's workspace.
      if (event.key?.startsWith("colosseum.local-workspace.v2.")) onWorkspaceEvent();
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
      value={{ status, lastSyncedAt, readOnlySections, retry: () => retryRef.current() }}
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
};

/** Sync status pill for the app shell topbar. Hidden when signed out. */
export function SyncStatusPill() {
  const { status, lastSyncedAt, retry } = useWorkspaceSync();
  if (status === "idle") return null;
  const label = PILL_LABELS[status];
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
          : status === "error"
            ? "Sync hit a problem. Your work is saved on this device; tap to retry."
            : "Syncing your workspace to your account…";
  const content = (
    <>
      {icon}
      <span className="sync-pill-full">{label.full}</span>
      <span className="sync-pill-short">{label.short}</span>
    </>
  );
  if (status === "error" || status === "unavailable" || status === "update-required") {
    return (
      <button
        type="button"
        className={`sync-pill is-${status}`}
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
