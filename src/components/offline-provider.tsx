"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { CloudOff, RefreshCw, Wifi, X } from "lucide-react";
import { OFFLINE_BANNER_TEXT, SHELL_ROUTES } from "@/lib/offline";
import { isPrivatePath } from "@/lib/site";

type OfflineState = { online: boolean };
const OfflineContext = createContext<OfflineState>({ online: true });

export function useOnline(): boolean {
  return useContext(OfflineContext).online;
}

/** Ask the service worker to cache the study-route shells (signed-in only
 *  in effect: signed-out fetches redirect to /login and are never stored). */
export function warmOfflineShell() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.ready
    .then((registration) => {
      registration.active?.postMessage({ type: "WARM_SHELL" });
    })
    .catch(() => undefined);
}

/**
 * Connectivity state + service-worker lifecycle for the whole app.
 * - Registers /sw.js in production only.
 * - Shows the offline banner and a reconnect notice (with a data refresh).
 * - When a new service worker takes over, offers a reload instead of
 *   stranding the student on a stale shell.
 */
export function OfflineProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [online, setOnline] = useState(true);
  const [justReconnected, setJustReconnected] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const wasOffline = useRef(false);

  useEffect(() => {
    const sync = () => {
      const isOnline = navigator.onLine;
      setOnline(isOnline);
      if (!isOnline) {
        wasOffline.current = true;
        setJustReconnected(false);
      } else if (wasOffline.current) {
        wasOffline.current = false;
        setJustReconnected(true);
        // Refresh server data now that the network is back; local study
        // progress made offline is already persisted on this device.
        router.refresh();
        warmOfflineShell();
        window.setTimeout(() => setJustReconnected(false), 6000);
      }
    };
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, [router]);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;
    let registration: ServiceWorkerRegistration | null = null;
    let hadController = Boolean(navigator.serviceWorker.controller);
    const onControllerChange = () => {
      // A new worker took over an already-controlled page: offer a reload
      // so the student never studies from a stale shell unknowingly.
      if (hadController) setUpdateReady(true);
      hadController = true;
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => {
        registration = reg;
        // Only warm/prefetch from inside the signed-in workspace: on public
        // pages those routes redirect to /login and must never be cached.
        if (isPrivatePath(pathname)) {
          warmOfflineShell();
          // Prefetch study routes so their JS chunks are cached for offline
          // soft navigation after a reload.
          for (const route of SHELL_ROUTES) router.prefetch(route);
        }
      })
      .catch(() => undefined);
    const checkForUpdate = () => {
      if (document.visibilityState === "visible") void registration?.update().catch(() => undefined);
    };
    document.addEventListener("visibilitychange", checkForUpdate);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      document.removeEventListener("visibilitychange", checkForUpdate);
    };
    // Registration runs once; pathname is read for the initial warm only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router]);

  const reload = useCallback(() => window.location.reload(), []);

  return (
    <OfflineContext.Provider value={{ online }}>
      {!online && (
        <div className="offline-banner" role="status" aria-live="polite">
          <CloudOff size={15} aria-hidden />
          <span>
            <strong>{OFFLINE_BANNER_TEXT}.</strong> Decks, quizzes, chapters and documents
            made available offline still work; generation, uploads and groups need a connection.
          </span>
        </div>
      )}
      {online && justReconnected && (
        <div className="offline-banner is-reconnected" role="status" aria-live="polite">
          <Wifi size={15} aria-hidden />
          <span>Back online — refreshing your workspace.</span>
          <button type="button" className="offline-banner-close" aria-label="Dismiss" onClick={() => setJustReconnected(false)}>
            <X size={14} />
          </button>
        </div>
      )}
      {updateReady && (
        <div className="offline-banner is-update" role="status" aria-live="polite">
          <RefreshCw size={15} aria-hidden />
          <span>A new version of Colosseum is ready.</span>
          <button type="button" className="offline-banner-action" onClick={reload}>
            Reload to update
          </button>
          <button type="button" className="offline-banner-close" aria-label="Dismiss update notice" onClick={() => setUpdateReady(false)}>
            <X size={14} />
          </button>
        </div>
      )}
      {children}
    </OfflineContext.Provider>
  );
}
