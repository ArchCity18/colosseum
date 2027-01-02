"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, LoaderCircle, Trash2, TriangleAlert } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  expectedDeleteConfirmation,
  isDeleteConfirmed,
} from "@/lib/account-data";
import { activeWorkspaceUserId, removeLocalWorkspaceCopy, setActiveWorkspaceUser } from "@/lib/local-workspace";
import { clearSyncStateFor } from "@/lib/workspace-sync";
import { clearOfflineDocumentsForUser } from "@/lib/offline-documents";

/**
 * Settings card for exporting your data and deleting your account.
 * Both actions go through /api/account, which acts only on the
 * signed-in caller. Deletion needs the account email typed back and a
 * sign-in from the last 30 minutes (enforced server-side); this card
 * explains the group consequences before anything is typed.
 */
export function AccountDataSettings() {
  const router = useRouter();
  const [email, setEmail] = useState<string | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [identityLoaded, setIdentityLoaded] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [needsFreshSignIn, setNeedsFreshSignIn] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void (async () => {
      const supabase = createClient();
      if (!supabase) { if (active) setIdentityLoaded(true); return; }
      const { data } = await supabase.auth.getUser();
      if (active) {
        setEmail(data.user?.email ?? null);
        setUserId(data.user?.id ?? null);
        setIdentityLoaded(true);
      }
    })();
    return () => { active = false; };
  }, []);

  async function exportData() {
    setExporting(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/account", {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(payload?.error || "Could not build your export. Please try again.");
      }
      const blob = await response.blob();
      const disposition = response.headers.get("content-disposition") ?? "";
      const filename = disposition.match(/filename="([^"]+)"/)?.[1]
        ?? "colosseum-account-export.json";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setMessage("Your export has downloaded. It lists your stored files but does not embed them — download any PDFs you want to keep from your library.");
    } catch (exportError) {
      setError(exportError instanceof Error ? exportError.message : "Could not build your export. Please try again.");
    } finally {
      setExporting(false);
    }
  }

  async function signOutAndReturn() {
    const supabase = createClient();
    const owner = activeWorkspaceUserId();
    if (supabase) await supabase.auth.signOut().catch(() => undefined);
    // Shared device (Stage E): leave no local workspace/snapshot.
    if (owner) { removeLocalWorkspaceCopy(owner); clearSyncStateFor(owner); }
    setActiveWorkspaceUser(null);
    router.push("/login?next=/settings");
    router.refresh();
  }

  async function deleteAccount(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!isDeleteConfirmed(confirmation, email)) return;
    setDeleting(true);
    setError("");
    setMessage("");
    setNeedsFreshSignIn(false);
    try {
      const response = await fetch("/api/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation }),
      });
      const payload = await response.json().catch(() => null) as
        { error?: string; code?: string } | null;
      if (!response.ok) {
        if (payload?.code === "recent_auth_required") setNeedsFreshSignIn(true);
        throw new Error(payload?.error || "Your account could not be deleted. Please try again.");
      }
      // The account is gone server-side. Clear this device's copies the
      // same way sign-out does, drop the now-dead session locally, and
      // leave the signed-in app. Other devices keep their offline copy
      // until sign-out there — the copy below says so honestly.
      const supabase = createClient();
      // Deletion must not leave the sync snapshot (memory/settings
      // values) behind on this device (Stage E).
      if (userId) {
        removeLocalWorkspaceCopy(userId);
        clearSyncStateFor(userId);
        await clearOfflineDocumentsForUser(userId).catch(() => undefined);
      }
      setActiveWorkspaceUser(null);
      if (supabase) await supabase.auth.signOut({ scope: "local" }).catch(() => undefined);
      router.push("/welcome");
      router.refresh();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "Your account could not be deleted. Please try again.");
      setDeleting(false);
    }
  }

  const expected = expectedDeleteConfirmation(email);
  const confirmed = isDeleteConfirmed(confirmation, email);

  return <section className="item-card account-data-card" aria-labelledby="account-data-heading">
    <h3 id="account-data-heading">Export or delete your account</h3>
    <p>
      Download a JSON copy of your account details, synced study workspace,
      saved academic records, stored-file list and group memberships. The
      export lists your PDFs and attachments but does not embed the files
      themselves, so download anything you want to keep from your library too.
    </p>
    <button type="button" className="button button-secondary" onClick={() => void exportData()} disabled={exporting || deleting}>
      {exporting
        ? <><LoaderCircle size={15} className="mfa-spin"/>Building your export…</>
        : <><Download size={15}/>Download my data (JSON)</>}
    </button>

    <div className="account-delete-zone">
      <p>
        <TriangleAlert size={15} aria-hidden="true"/>{" "}
        <strong>Deleting your account is permanent.</strong> Your profile,
        synced workspace, academic records, stored files, group messages and
        uploads, and decks and quizzes you own are deleted. A study group you
        created passes to its oldest other admin (or oldest member); a group
        only you are in is deleted. This device&rsquo;s offline copies are
        removed now; sign out on your other devices to remove theirs. For
        safety, deletion needs a sign-in from the last 30 minutes.
      </p>
      <form onSubmit={deleteAccount}>
        <label htmlFor="account-delete-confirmation">
          Type <strong>{expected}</strong> to confirm
        </label>
        <input
          id="account-delete-confirmation"
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
          placeholder={identityLoaded ? expected : "Loading your account…"}
          disabled={deleting || !identityLoaded}
        />
        <button
          type="submit"
          className="button button-secondary danger-button"
          disabled={!identityLoaded || !confirmed || deleting || exporting}
        >
          {deleting
            ? <><LoaderCircle size={15} className="mfa-spin"/>Deleting your account…</>
            : <><Trash2 size={15}/>Delete my account permanently</>}
        </button>
      </form>
      {needsFreshSignIn && <button type="button" className="button button-secondary" onClick={() => void signOutAndReturn()}>
        Sign out and sign back in
      </button>}
    </div>

    {error && <p className="mfa-message mfa-error" role="alert">{error}</p>}
    {message && <p className="mfa-message mfa-success" role="status">{message}</p>}
  </section>;
}
