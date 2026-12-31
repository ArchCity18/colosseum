"use client";

import { useEffect, useState } from "react";
import { Download, RefreshCw, TriangleAlert } from "lucide-react";
import { useWorkspaceSync } from "@/components/workspace-sync-provider";
import {
  MAX_AGENT_AUDIT_ITEMS,
  MAX_CONFIDENCE_LOG_ITEMS,
  MAX_DOCUMENT_META_ITEMS,
  WORKSPACE_EVENT,
  discardWorkspaceRecovery,
  exportWorkspaceRecovery,
  readWorkspace,
  workspaceRecovery,
  type WorkspaceRecoveryMeta,
} from "@/lib/local-workspace";
import { MAX_STORED_CHATS } from "@/lib/chat-history";
import { sectionSizeReport, splitWorkspace } from "@/lib/workspace-sync";

function formatMib(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Settings card for sync health (Stage 4): section sizes against the
 * 8 MiB ceiling before they bite, the honest caps, and the recovery
 * path when local data was quarantined -- restore from the account,
 * export the exact quarantined bytes, or confirm the deletion.
 */
export function SyncHealthSettings() {
  const {
    status, lastSyncedAt, syncIssue, sectionSizes, quarantinedSections,
    retry, restoreFromAccount, confirmMassDeletion,
  } = useWorkspaceSync();
  const [recovery, setRecovery] = useState<WorkspaceRecoveryMeta | null>(null);
  const [localSizes, setLocalSizes] = useState(sectionSizes);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const refresh = () => {
      setRecovery(workspaceRecovery());
      setLocalSizes(sectionSizeReport(splitWorkspace(readWorkspace())));
    };
    refresh();
    window.addEventListener(WORKSPACE_EVENT, refresh);
    return () => window.removeEventListener(WORKSPACE_EVENT, refresh);
  }, []);

  const sizes = (sectionSizes.length > 0 ? sectionSizes : localSizes)
    .filter((entry) => entry.bytes > 1024)
    .slice(0, 5);
  const needsRecovery = status === "recovery-needed" || quarantinedSections.length > 0;

  function downloadRecovery() {
    const exported = exportWorkspaceRecovery();
    if (!exported) {
      setMessage("No recovery copy is stored on this device.");
      return;
    }
    const url = URL.createObjectURL(
      new Blob([exported.content], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = exported.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setMessage(
      "Recovery copy downloaded. It holds the exact data this device could not read, so keep it somewhere safe.",
    );
  }

  return (
    <section className="item-card" aria-labelledby="sync-health-heading">
      <h3 id="sync-health-heading">Sync health and storage limits</h3>
      <p>
        Status: <strong>{status}</strong>
        {lastSyncedAt
          ? <> · last synced {new Date(lastSyncedAt).toLocaleString()}</>
          : null}
        . Each part of your workspace syncs as its own section with an
        8 MiB limit. A section over the limit stays on this device only
        until large items are removed — sizes below warn you before that.
      </p>
      {syncIssue ? (
        <p className="sync-health-warn">
          <TriangleAlert size={15} aria-hidden="true" /> {syncIssue}
        </p>
      ) : null}
      {sizes.length > 0 ? (
        <ul className="sync-health-sizes">
          {sizes.map((entry) => (
            <li key={entry.section}>
              <span>{entry.section}</span>
              <span className={entry.level === "ok" ? undefined : "sync-health-warn"}>
                {formatMib(entry.bytes)} of 8 MiB
                {entry.level === "over"
                  ? " — over the limit, not syncing"
                  : entry.level !== "ok"
                    ? " — nearly full"
                    : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <p>
        Honest caps, applied on every device: assistant history keeps the
        newest {MAX_STORED_CHATS} chats (older chats are removed
        everywhere), document details keep the newest{" "}
        {MAX_DOCUMENT_META_ITEMS}, the confidence log keeps the newest{" "}
        {MAX_CONFIDENCE_LOG_ITEMS} entries, and the agent audit log keeps
        the newest {MAX_AGENT_AUDIT_ITEMS}. Deletions are remembered for
        180 days so a device that was offline still learns about them.
      </p>
      {needsRecovery || recovery ? (
        <div>
          <p>
            <strong>Recovery copy on this device.</strong>{" "}
            {recovery
              ? `${recovery.reason} (${new Date(recovery.at).toLocaleString()}${
                  recovery.truncated ? ", stored truncated because browser storage was full" : ""
                }). Your account copy has not been deleted.`
              : "Sync is holding part of your workspace instead of deleting your account copy."}
          </p>
          <div className="sync-health-actions">
            <button type="button" className="button button-secondary" onClick={restoreFromAccount}>
              <RefreshCw size={15} aria-hidden="true" /> Restore from my account
            </button>
            <button type="button" className="button button-secondary" onClick={downloadRecovery}>
              <Download size={15} aria-hidden="true" /> Download recovery copy
            </button>
            {needsRecovery ? (
              <button
                type="button"
                className="button button-secondary danger-button"
                onClick={() => {
                  if (confirm(
                    "Confirm this deletion is real? The missing items will be deleted from your account and your other devices. Download the recovery copy first if you are unsure.",
                  )) {
                    confirmMassDeletion();
                    setRecovery(null);
                    setMessage("Deletion confirmed. Sync will now apply it everywhere.");
                  }
                }}
              >
                Confirm deletion everywhere
              </button>
            ) : (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => {
                  discardWorkspaceRecovery();
                  setRecovery(null);
                  setMessage("Recovery copy discarded from this device.");
                }}
              >
                Discard recovery copy
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="sync-health-actions">
          <button type="button" className="button button-secondary" onClick={retry}>
            <RefreshCw size={15} aria-hidden="true" /> Sync now
          </button>
        </div>
      )}
      {message ? <p role="status">{message}</p> : null}
    </section>
  );
}
