"use client";

import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  Bell,
  BookOpen,
  BookOpenText,
  CalendarDays,
  ChartNoAxesCombined,
  CircleHelp,
  FileText,
  FolderOpen,
  Layers3,
  LayoutDashboard,
  Menu,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Sun,
  UsersRound,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { navigation } from "@/lib/navigation";
import { isPrivatePath, isPublicPath } from "@/lib/site";
import { activeWorkspaceUserId, removeLocalWorkspaceCopy, setActiveWorkspaceUser } from "@/lib/local-workspace";
import { clearSyncStateFor } from "@/lib/workspace-sync";
import { shouldKeepLocalOwner } from "@/lib/offline";
import { clearOfflineDocumentsForUser } from "@/lib/offline-documents";
import { warmOfflineShell } from "@/components/offline-provider";
import { SyncStatusPill, flushWorkspaceSync } from "@/components/workspace-sync-provider";
import { EddyLauncher } from "@/components/eddy-launcher";
import { EddyGuide } from "@/components/eddy-guide";

const iconMap = {
  LayoutDashboard,
  UsersRound,
  BookOpen,
  BookOpenText,
  FolderOpen,
  Layers3,
  CalendarDays,
  ChartNoAxesCombined,
  Sparkles,
  ShieldCheck,
};

const guideTargetByHref: Record<string, string> = {
  "/": "nav-overview",
  "/courses": "nav-courses",
  "/textbook": "nav-textbook",
  "/flashcards": "nav-flashcards",
  "/quizzes": "nav-quizzes",
  "/assistant": "nav-assistant",
};

const adminNavigation = {
  label: "Admin",
  href: "/admin",
  icon: "ShieldCheck",
  section: "admin",
} as const;

const actions = [
  { label: "New study group", href: "/groups", icon: UsersRound },
  { label: "Add resource", href: "/resources", icon: FileText },
  { label: "Make textbook chapter", href: "/textbook", icon: BookOpenText },
  { label: "Create flashcards", href: "/flashcards", icon: Layers3 },
  { label: "Create quiz", href: "/quizzes", icon: BookOpen },
  { label: "Study assistant", href: "/assistant", icon: Sparkles },
  { label: "Add academic result", href: "/academic", icon: ChartNoAxesCombined },
  { label: "Add study task", href: "/planner", icon: CalendarDays },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [profile, setProfile] = useState<{ name: string; email: string } | null>(null);
  const [platformAdmin, setPlatformAdmin] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");

  const visibleNavigation = useMemo(
    () => (platformAdmin ? [...navigation, adminNavigation] : navigation),
    [platformAdmin]
  );

  const active =
    visibleNavigation.find(
      (item) => item.href === pathname || (item.href !== "/" && pathname.startsWith(`${item.href}/`))
    )?.label ?? (pathname === "/" ? "Overview" : "Workspace");

  const filtered = useMemo(
    () => visibleNavigation.filter((item) => item.label.toLowerCase().includes(query.toLowerCase())),
    [visibleNavigation, query]
  );

  useEffect(() => {
    // The inline script in layout.tsx already resolved saved choice ->
    // system preference before first paint; adopt that result instead of
    // re-deciding (which used to force light and flash). Students who
    // never toggled keep following their system preference live.
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const storedTheme = window.localStorage.getItem("colosseum.theme");
    const initialTheme =
      storedTheme === "dark" || storedTheme === "light"
        ? storedTheme
        : systemTheme.matches
          ? "dark"
          : "light";
    document.documentElement.dataset.theme = initialTheme;
    if (initialTheme === "dark") window.setTimeout(() => setTheme("dark"), 0);
    const onSystemTheme = (event: MediaQueryListEvent) => {
      if (window.localStorage.getItem("colosseum.theme")) return;
      const next = event.matches ? "dark" : "light";
      document.documentElement.dataset.theme = next;
      setTheme(next);
    };
    systemTheme.addEventListener("change", onSystemTheme);

    const supabase = createClient();
    if (supabase) {
      let mounted = true;
      const syncUser = async (user: {
        id: string;
        user_metadata?: Record<string, unknown>;
        email?: string;
      }) => {
        setActiveWorkspaceUser(user.id);
        setProfile({
          name: String(user.user_metadata?.display_name || user.email?.split("@")[0] || "Student"),
          email: user.email || "",
        });
        const { data: role } = await supabase
          .from("platform_admins")
          .select("user_id")
          .eq("user_id", user.id)
          .maybeSingle();
        if (mounted) setPlatformAdmin(Boolean(role));
      };

      // Local session first (no network): offline, the student keeps
      // studying from this device instead of being bounced to /login.
      // getUser() then verifies with the server when reachable; online
      // auth rules are unchanged.
      supabase.auth.getSession().then(({ data }) => {
        if (data.session?.user) void syncUser(data.session.user);
      });
      supabase.auth.getUser().then(({ data, error }) => {
        if (data.user) void syncUser(data.user);
        else if (error && navigator.onLine && !activeWorkspaceUserId()) {
          setProfile(null);
        }
      }).catch(() => undefined);

      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange((event, session) => {
        const user = session?.user;
        if (!user) {
          // Distinguish offline from signed out: only an explicit sign-out
          // (or an online no-session state) clears the local owner and the
          // account's offline documents. A network failure never does.
          const explicitSignOut = event === "SIGNED_OUT";
          if (!shouldKeepLocalOwner({ online: navigator.onLine, hasSession: false, explicitSignOut })) {
            const previousOwner = activeWorkspaceUserId();
            if (previousOwner) {
              void clearOfflineDocumentsForUser(previousOwner).catch(() => undefined);
              // Shared device (Stage E): no workspace/memory snapshot
              // of the signed-out account stays in this browser.
              removeLocalWorkspaceCopy(previousOwner);
              clearSyncStateFor(previousOwner);
            }
            setActiveWorkspaceUser(null);
            setProfile(null);
            setPlatformAdmin(false);
          }
        } else {
          window.setTimeout(() => {
            const previousOwner = activeWorkspaceUserId();
            if (previousOwner && previousOwner !== user.id) {
              // Account switch on a shared device: the previous
              // account's offline PDFs, workspace copy and sync
              // snapshot do not carry over (Stage E).
              void clearOfflineDocumentsForUser(previousOwner).catch(() => undefined);
              removeLocalWorkspaceCopy(previousOwner);
              clearSyncStateFor(previousOwner);
            }
            void syncUser(user);
            warmOfflineShell();
          }, 0);
        }
      });

      return () => {
        mounted = false;
        subscription.unsubscribe();
        systemTheme.removeEventListener("change", onSystemTheme);
      };
    }
    return () => systemTheme.removeEventListener("change", onSystemTheme);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.querySelector<HTMLInputElement>(".topbar-search input")?.focus();
      }
      if (event.key === "Escape") {
        setQuickOpen(false);
        setProfileOpen(false);
        setMenuOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem("colosseum.theme", next);
  }

  async function signOut() {
    const supabase = createClient();
    if (!supabase) {
      setNotice("Sign-out is available once account access is connected.");
      return;
    }
    const owner = activeWorkspaceUserId();
    // Push queued workspace edits to the account first, but never
    // block sign-out forever on a slow or failing sync. Local
    // copies are removed on sign-out (shared device, Stage E), so
    // unsynced edits need an explicit choice, never silent loss.
    const flushed = await Promise.race([
      flushWorkspaceSync(),
      new Promise<boolean>((resolve) => window.setTimeout(() => resolve(false), 3000)),
    ]);
    if (!flushed && !window.confirm(
      "Some changes have not synced to your account yet. Signing out removes this device's copy, so those unsynced changes would be lost. Sign out anyway?",
    )) {
      return;
    }
    const { error } = await supabase.auth.signOut();
    if (!error) {
      // Offline copies belong to the account, not the device: remove
      // them, plus the workspace copy and sync snapshot (which holds
      // memory/settings values). The account copy re-pulls on the
      // next sign-in; nothing is deleted server-side.
      if (owner) {
        await clearOfflineDocumentsForUser(owner).catch(() => undefined);
        removeLocalWorkspaceCopy(owner);
        clearSyncStateFor(owner);
      }
      setActiveWorkspaceUser(null);
      setProfile(null);
      setProfileOpen(false);
      router.push("/login");
      router.refresh();
    }
  }

  // Public pages (landing, auth, help, terms, privacy) and unknown URLs
  // (the 404 page) render without the signed-in workspace chrome.
  if (isPublicPath(pathname) || !isPrivatePath(pathname)) {
    return <div className="auth-app-shell">{children}</div>;
  }

  return (
    <div className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      <button
        className="mobile-nav-trigger"
        aria-label={menuOpen ? "Close navigation" : "Open navigation"}
        aria-controls="app-sidebar"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <Menu size={18} />
      </button>

      <aside id="app-sidebar" className={`sidebar ${menuOpen ? "sidebar-open" : ""}`}>
        <div className="brand">
          <Link href="/" className="brand-home" aria-label="Colosseum home">
            <Image className="brand-wordmark" src="/colosseum-logo.png" width={1265} height={304} alt="" priority />
            <Image className="brand-symbol" src="/colosseum-mark.png" width={389} height={292} alt="" />
          </Link>
          {/* No close X beside the logo (Archilles, 2027-01-01): the
              mobile drawer closes via the menu toggle, the scrim,
              Escape, or tapping any nav link. */}
        </div>

        <nav className="side-nav" aria-label="Main navigation">
          <div className="nav-section">
            <span className="nav-heading">Workspace</span>
            {visibleNavigation
              .filter((item) => item.section === "workspace")
              .map((item) => {
                const Icon = iconMap[item.icon as keyof typeof iconMap] ?? BookOpen;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-label={item.label}
                    data-guide={guideTargetByHref[item.href]}
                    title={sidebarCollapsed ? item.label : undefined}
                    onClick={() => setMenuOpen(false)}
                    className={`nav-item ${active === item.label ? "selected" : ""}`} aria-current={active === item.label ? "page" : undefined}
                  >
                    <Icon size={17} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
          </div>

          <div className="nav-section">
            <span className="nav-heading">Progress</span>
            {visibleNavigation
              .filter((item) => item.section === "intelligence")
              .map((item) => {
                const Icon = iconMap[item.icon as keyof typeof iconMap] ?? ChartNoAxesCombined;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-label={item.label}
                    data-guide={guideTargetByHref[item.href]}
                    title={sidebarCollapsed ? item.label : undefined}
                    onClick={() => setMenuOpen(false)}
                    className={`nav-item ${active === item.label ? "selected" : ""}`} aria-current={active === item.label ? "page" : undefined}
                  >
                    <Icon size={17} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
          </div>

          {platformAdmin && (
            <div className="nav-section">
              <span className="nav-heading">Admin</span>
              {visibleNavigation
                .filter((item) => item.section === "admin")
                .map((item) => {
                  const Icon = iconMap[item.icon as keyof typeof iconMap] ?? ShieldCheck;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      aria-label={item.label}
                    data-guide={guideTargetByHref[item.href]}
                      title={sidebarCollapsed ? item.label : undefined}
                      onClick={() => setMenuOpen(false)}
                      className={`nav-item ${active === item.label ? "selected" : ""}`} aria-current={active === item.label ? "page" : undefined}
                    >
                      <Icon size={17} />
                      <span>{item.label}</span>
                    </Link>
                  );
                })}
            </div>
          )}
        </nav>

        <div className="sidebar-bottom">
          <div className="sidebar-create-wrap">
            <button
              className="sidebar-create"
              onClick={() => setQuickOpen((open) => !open)}
              aria-expanded={quickOpen}
              title={sidebarCollapsed ? "New item" : undefined}
            >
              <Plus size={16} />
              <span>New item</span>
            </button>
            {quickOpen && (
              <div className="quick-action-menu sidebar-quick-menu">
                <strong>Create</strong>
                {actions.map(({ label, href, icon: Icon }) => (
                  <Link key={href} href={href} onClick={() => setQuickOpen(false)}>
                    <Icon size={15} />
                    {label}
                    <ArrowRight size={13} />
                  </Link>
                ))}
              </div>
            )}
          </div>

          <button
            className="profile-button"
            onClick={() => setProfileOpen((open) => !open)}
            aria-expanded={profileOpen}
          >
            <div className="avatar">{profile?.name.slice(0, 1).toUpperCase() || "S"}</div>
            <span className="profile-copy">
              <strong>{profile?.name || "Student"}</strong>
              <small>{profile?.email || "Local workspace"}</small>
            </span>
            <Settings2 size={15} />
          </button>

          {profileOpen && (
            <div className="sidebar-profile-menu">
              <strong>{profile?.email || "Account"}</strong>
              <Link href="/settings" onClick={() => setProfileOpen(false)}>
                Settings
              </Link>
              <button type="button" onClick={toggleTheme}>
                {theme === "light" ? <Moon size={14} /> : <Sun size={14} />}
                {theme === "light" ? "Dark mode" : "Light mode"}
              </button>
              {profile ? (
                <button type="button" onClick={signOut}>
                  Sign out
                </button>
              ) : (
                <Link href="/login" onClick={() => setProfileOpen(false)}>
                  Sign in
                </Link>
              )}
            </div>
          )}
        </div>
      </aside>

      {menuOpen && (
        <button
          className="mobile-scrim"
          aria-label="Close navigation"
          onClick={() => setMenuOpen(false)}
        />
      )}

      <section className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <Link href="/" className="mobile-brand" aria-label="Colosseum home">
              <Image src="/colosseum-mark.png" width={389} height={292} alt="" />
            </Link>
            <button
              className="icon-button collapse-toggle"
              aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
              onClick={() => setSidebarCollapsed((value) => !value)}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
            </button>
            <div className="breadcrumb">
              <Link href="/">Workspace</Link>
              <span className="crumb-sep">/</span>
              <strong>{active}</strong>
            </div>
          </div>

          <div className="topbar-actions">
            <span data-guide="sync-pill"><SyncStatusPill /></span>
            <EddyLauncher />
            <label className="topbar-search">
              <Search size={15} />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Jump to page..."
                aria-label="Jump to page"
              />
              <kbd>Ctrl K</kbd>
              {query && (
                <div className="top-search-results">
                  {filtered.length ? (
                    filtered.map((item) => (
                      <Link href={item.href} key={item.href} onClick={() => setQuery("")}>
                        <span>{item.label}</span>
                        <ArrowRight size={13} />
                      </Link>
                    ))
                  ) : (
                    <span className="search-empty">No pages match &ldquo;{query}&rdquo;.</span>
                  )}
                </div>
              )}
            </label>

            <button
              className="icon-button"
              onClick={toggleTheme}
              aria-label={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
              title={theme === "light" ? "Dark mode" : "Light mode"}
            >
              {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
            </button>

            <details className="topbar-menu">
              <summary aria-label="Notifications">
                <Bell size={16} />
              </summary>
              <div className="popover notification-popover">
                <strong>Notifications</strong>
                <p>No new updates. Group messages and task reminders will appear here.</p>
                <Link href="/planner">
                  Open planner <ArrowRight size={13} />
                </Link>
              </div>
            </details>
          </div>
        </header>

        <div className="page-content">
          {notice && (
            <div role="status" className="notice">
              <CircleHelp size={15} />
              <span>{notice}</span>
              <button onClick={() => setNotice("")} aria-label="Dismiss">
                <X size={14} />
              </button>
            </div>
          )}

          {children}

          <footer className="page-footer">
            <span>Colosseum</span>
            <div>
              <Link href="/settings">Settings</Link>
              <Link href="/help">Help</Link>
              <Link href="/privacy">Privacy policy</Link>
              <Link href="/terms">Terms</Link>
            </div>
          </footer>
        </div>
      </section>

      <nav className="mobile-tabbar" aria-label="Primary navigation">
        {[
          { label: "Home", href: "/", icon: LayoutDashboard },
          { label: "Groups", href: "/groups", icon: UsersRound },
          { label: "Courses", href: "/courses", icon: BookOpen },
          { label: "Academic", href: "/academic", icon: ChartNoAxesCombined },
        ].map(({ label, href, icon: Icon }) => {
          const selected = href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);
          return (
            <Link key={href} href={href} className={`mobile-tab ${selected ? "is-active" : ""}`} aria-current={selected ? "page" : undefined}>
              <Icon size={19} strokeWidth={selected ? 2.2 : 1.8} />
              <span>{label}</span>
            </Link>
          );
        })}
      </nav>
      <EddyGuide />
    </div>
  );
}
