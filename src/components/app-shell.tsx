"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import {
  ArrowRight, BookOpen, CalendarDays, ChartNoAxesCombined, ChevronDown,
  Bell, CircleHelp, FileText, FolderOpen, Layers3, LayoutDashboard, Menu,
  Moon, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings2, ShieldCheck, Sparkles,
  Sun, UsersRound, X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { navigation } from "@/lib/navigation";

const iconMap = { LayoutDashboard, UsersRound, BookOpen, FolderOpen, Layers3, CalendarDays, ChartNoAxesCombined, Sparkles, ShieldCheck };
const adminNavigation = { label: "Admin dashboard", href: "/admin", icon: "ShieldCheck", section: "admin" } as const;
const actions = [
  { label: "Create a study group", href: "/groups", icon: UsersRound },
  { label: "Upload a resource", href: "/resources", icon: FileText },
  { label: "Create flashcards", href: "/flashcards", icon: Layers3 },
  { label: "Start a quiz", href: "/quizzes", icon: BookOpen },
  { label: "Ask the AI assistant", href: "/assistant", icon: Sparkles },
  { label: "Add academic results", href: "/academic", icon: ChartNoAxesCombined },
  { label: "Add a study task", href: "/planner", icon: CalendarDays },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [notice, setNotice] = useState("");
  const [query, setQuery] = useState("");
  const [profile, setProfile] = useState<{ name: string; email: string } | null>(null);
  const [platformAdmin, setPlatformAdmin] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const visibleNavigation = useMemo(() => platformAdmin ? [...navigation, adminNavigation] : navigation, [platformAdmin]);
  const active = visibleNavigation.find((item) => item.href === pathname || (item.href !== "/" && pathname.startsWith(`${item.href}/`)))?.label ?? (pathname === "/" ? "Overview" : "Workspace");
  const filtered = useMemo(() => visibleNavigation.filter((item) => item.label.toLowerCase().includes(query.toLowerCase())), [visibleNavigation, query]);

  useEffect(() => {
    const storedTheme = window.localStorage.getItem("colosseum.theme");
    const initialTheme = storedTheme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = initialTheme;
    if (initialTheme === "dark") window.setTimeout(() => setTheme("dark"), 0);
    const supabase = createClient();
    if (supabase) {
      let active = true;
      const syncUser = async (user: { id: string; user_metadata?: Record<string, unknown>; email?: string }) => {
        setProfile({ name: String(user.user_metadata?.display_name || user.email?.split("@")[0] || "Student"), email: user.email || "" });
        const { data: role } = await supabase.from("platform_admins").select("user_id").eq("user_id", user.id).maybeSingle();
        if (active) setPlatformAdmin(Boolean(role));
      };
      supabase.auth.getUser().then(({ data }) => { if (data.user) void syncUser(data.user); });
      const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
        const user = session?.user;
        if (!user) { setProfile(null); setPlatformAdmin(false); }
        else window.setTimeout(() => { void syncUser(user); }, 0);
      });
      return () => { active = false; subscription.unsubscribe(); };
    }
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.querySelector<HTMLInputElement>(".topbar-search input")?.focus();
      }
      if (event.key === "Escape") { setQuickOpen(false); setProfileOpen(false); setAccountOpen(false); }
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
    if (!supabase) { setNotice("Sign-out will be available once account access is set up."); return; }
    const { error } = await supabase.auth.signOut();
    if (!error) { setProfile(null); setProfileOpen(false); router.push("/login"); router.refresh(); }
  }

  if (pathname === "/login" || pathname === "/mfa" || pathname === "/welcome") return <main className="auth-app-shell">{children}</main>;

  return <main className={`app-shell ${sidebarCollapsed ? "sidebar-collapsed" : ""}`}>
    <button className="mobile-nav-trigger" aria-label="Open navigation" onClick={() => setMenuOpen(true)}><Menu size={19}/></button>
    <aside className={`sidebar ${menuOpen ? "sidebar-open" : ""}`}>
      <div className="brand"><Link href="/" className="brand-home"><div className="brand-mark">◈</div><span className="brand-name">colosseum</span></Link><button className="mobile-close icon-button" aria-label="Close menu" onClick={() => setMenuOpen(false)}><X size={18}/></button></div>
      <button className="workspace-switch" aria-label="Personal learning space" onClick={() => setNotice("University workspaces will show up here when your school account is available.")}><div className="workspace-avatar">C</div><span className="workspace-copy"><strong>My workspace</strong><small>Your personal study space</small></span><ChevronDown size={15} className="muted"/></button>
      <label className="side-search"><Search size={15}/><input id="workspace-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search workspace" aria-label="Search navigation"/><kbd>Ctrl K</kbd></label>
      <nav className="side-nav" aria-label="Main navigation">
        <div className="nav-section"><span className="nav-heading">YOUR WORKSPACE</span>{filtered.filter((item) => item.section === "workspace").map((item) => { const Icon = iconMap[item.icon as keyof typeof iconMap] ?? BookOpen; return <Link key={item.href} href={item.href} aria-label={item.label} title={sidebarCollapsed?item.label:undefined} onClick={() => setMenuOpen(false)} className={`nav-item ${active === item.label ? "selected" : ""}`}><Icon size={17}/><span>{item.label}</span></Link>; })}</div>
        <div className="nav-section"><span className="nav-heading">YOUR PROGRESS</span>{filtered.filter((item) => item.section === "intelligence").map((item) => { const Icon = iconMap[item.icon as keyof typeof iconMap] ?? ChartNoAxesCombined; return <Link key={item.href} href={item.href} aria-label={item.label} title={sidebarCollapsed?item.label:undefined} onClick={() => setMenuOpen(false)} className={`nav-item ${active === item.label ? "selected" : ""}`}><Icon size={17}/><span>{item.label}</span></Link>; })}</div>
        {platformAdmin&&<div className="nav-section"><span className="nav-heading">ADMINISTRATION</span>{filtered.filter((item) => item.section === "admin").map((item) => { const Icon = iconMap[item.icon as keyof typeof iconMap] ?? ShieldCheck; return <Link key={item.href} href={item.href} aria-label={item.label} title={sidebarCollapsed?item.label:undefined} onClick={() => setMenuOpen(false)} className={`nav-item ${active === item.label ? "selected" : ""}`}><Icon size={17}/><span>{item.label}</span></Link>; })}</div>}
      </nav>
      <div className="sidebar-bottom"><Link className="plan-card" href="/assistant"><div className="plan-icon"><Sparkles size={15}/></div><div><strong>Study assistant</strong><span>Help with a tricky concept</span></div><ArrowRight size={15}/></Link><div className="sidebar-create-wrap"><button className="sidebar-create" onClick={() => setQuickOpen((open) => !open)} aria-expanded={quickOpen}><Plus size={16}/> New study item</button>{quickOpen&&<div className="quick-action-menu sidebar-quick-menu"><strong>What would you like to work on?</strong>{actions.map(({label,href,icon:Icon})=><Link key={href} href={href} onClick={()=>setQuickOpen(false)}><Icon size={15}/>{label}<ArrowRight size={13}/></Link>)}</div>}</div><button className="profile-button" onClick={() => setProfileOpen((open) => !open)} aria-expanded={profileOpen}><div className="avatar avatar-user">{profile?.name.slice(0,1).toUpperCase() || "S"}</div><span className="profile-copy"><strong>{profile?.name || "Your profile"}</strong><small>{profile?.email || "Personal study space"}</small></span><Settings2 size={16} className="muted"/></button>{profileOpen&&<div className="sidebar-profile-menu"><strong>{profile?.email || "Your Colosseum settings"}</strong><Link href="/settings" onClick={()=>setProfileOpen(false)}>Account settings</Link><button className="theme-toggle" onClick={toggleTheme}>{theme === "light" ? <Moon size={14}/> : <Sun size={14}/>} Switch to {theme === "light" ? "dark" : "light"} mode</button>{profile ? <button onClick={signOut}>Sign out</button> : <Link href="/login" onClick={()=>setProfileOpen(false)}>Sign in</Link>}</div>}</div>
    </aside>
    {menuOpen && <button className="mobile-scrim" aria-label="Close navigation" onClick={() => setMenuOpen(false)}/>}
    <section className="main-area">
      <header className="topbar"><div className="breadcrumb"><Link href="/">Your workspace</Link><span className="crumb-sep">/</span><strong>{active}</strong></div><div className="topbar-actions"><button className="icon-button collapse-toggle" aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"} title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"} onClick={()=>setSidebarCollapsed(value=>!value)}>{sidebarCollapsed?<PanelLeftOpen size={17}/>:<PanelLeftClose size={17}/>}</button><label className="topbar-search"><Search size={15}/><input value={query} onChange={(event)=>setQuery(event.target.value)} placeholder="Find a page" aria-label="Search workspace"/><kbd>Ctrl K</kbd>{query&&<div className="top-search-results">{filtered.length?filtered.map(item=><Link href={item.href} key={item.href} onClick={()=>setQuery("")}><span>{item.label}</span><ArrowRight size={13}/></Link>):<span className="search-empty">No pages match that search.</span>}</div>}</label><details className="topbar-menu"><summary aria-label="Notifications"><Bell size={17}/></summary><div className="popover notification-popover"><strong>Notifications</strong><p>You’re all caught up. Group updates and due date reminders will show up here when they’re available.</p><Link href="/planner">Check your planner <ArrowRight size={13}/></Link></div></details><div className="account-menu-wrap"><button className="topbar-avatar" onClick={()=>setAccountOpen(value=>!value)} aria-expanded={accountOpen} aria-label="Open account menu">{profile?.name.slice(0,1).toUpperCase()||"S"}</button>{accountOpen&&<div className="popover account-popover"><strong>{profile?.name||"Your profile"}</strong><small>{profile?.email||"Personal study space"}</small><Link href="/settings" onClick={()=>setAccountOpen(false)}>Account settings</Link><button className="theme-toggle" onClick={toggleTheme}>{theme === "light" ? <Moon size={14}/> : <Sun size={14}/>} Switch to {theme === "light" ? "dark" : "light"} mode</button>{profile?<button onClick={signOut}>Sign out</button>:<Link href="/login" onClick={()=>setAccountOpen(false)}>Sign in</Link>}</div>}</div></div></header>
      <div className="page-content">{notice&&<div role="status" className="notice"><CircleHelp size={15}/><span>{notice}</span><button onClick={()=>setNotice("")} aria-label="Dismiss"><X size={14}/></button></div>}{children}<footer className="page-footer"><span>Colosseum <i/> Learn together. Make informed decisions.</span><div><Link href="/settings">Privacy & settings</Link><Link href="/help">Help & support</Link><Link href="/help"><CircleHelp size={13}/> Help</Link></div></footer></div>
    </section>
  </main>;
}

