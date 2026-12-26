import Link from "next/link";
import { redirect } from "next/navigation";
import { Activity, ArrowLeft, BookOpen, FileText, MessageSquare, ShieldCheck, UsersRound } from "lucide-react";
import { createClient } from "@/lib/supabase/server";

type SignupDay = { day: string; count: number };
type GroupActivity = { name: string; members: number; messages_7d: number; last_message_at: string | null };
type AdminStats = {
  total_users: number; new_users_30d: number; active_users_7d: number; active_users_30d: number;
  total_groups: number; new_groups_30d: number; total_memberships: number;
  total_messages: number; messages_7d: number; feedback_7d: number;
  group_files: number; group_file_bytes: number; textbook_pdfs: number; textbook_bytes: number;
  academic_courses: number; verified_academic_courses: number; draft_academic_courses: number;
  signups_by_day: SignupDay[]; group_activity: GroupActivity[];
};

const number = new Intl.NumberFormat();
function prettyBytes(value: number) { return value < 1024 * 1024 ? `${(value / 1024).toFixed(0)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB`; }

export default async function AdminPage() {
  const supabase = await createClient();
  if (!supabase) redirect("/login");
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: role } = await supabase.from("platform_admins").select("role").eq("user_id", user.id).maybeSingle();
  if (!role || !["owner", "admin"].includes(role.role)) redirect("/");

  const { data, error } = await supabase.rpc("admin_dashboard_stats");
  if (error || !data) return <main className="admin-page"><Link href="/" className="back-link"><ArrowLeft size={14}/> Workspace</Link><div className="admin-error"><ShieldCheck size={22}/><h1>Analytics aren’t available yet</h1><p>Check that migration 0005_platform_admin_analytics.sql has been applied in Supabase, then refresh this page.</p></div></main>;
  const stats = data as unknown as AdminStats;
  const maxSignups = Math.max(1, ...stats.signups_by_day.map((day) => day.count));

  return <main className="admin-page">
    <Link href="/" className="back-link"><ArrowLeft size={14}/> Workspace</Link>
    <div className="admin-heading"><div><span className="admin-eyebrow"><ShieldCheck size={14}/> PRIVATE ADMIN VIEW</span><h1>Platform overview</h1><p>Account, study-group, and file activity at a glance.</p></div><div className="admin-as-of"><span className="admin-live-dot"/>Updated when this page loads</div></div>
    <div className="admin-metric-grid">
      <Metric icon={UsersRound} label="Student accounts" value={stats.total_users} note={`+${number.format(stats.new_users_30d)} in the last 30 days`}/>
      <Metric icon={Activity} label="Active this week" value={stats.active_users_7d} note={`${number.format(stats.active_users_30d)} signed in this month`}/>
      <Metric icon={UsersRound} label="Study groups" value={stats.total_groups} note={`+${number.format(stats.new_groups_30d)} in the last 30 days`}/>
      <Metric icon={MessageSquare} label="Messages this week" value={stats.messages_7d} note={`${number.format(stats.feedback_7d)} feedback posts`}/>
    </div>
    <div className="admin-main-grid">
      <section className="admin-panel admin-signups"><div className="admin-panel-heading"><div><span>ACCOUNT GROWTH</span><h2>New accounts</h2></div><small>Last 14 days</small></div><div className="admin-bar-chart" role="img" aria-label="New account counts by day for the last 14 days">{stats.signups_by_day.map((day) => <div className="admin-bar-column" key={day.day} title={`${day.count} new accounts on ${day.day}`}><strong>{day.count > 0 ? day.count : ""}</strong><i style={{ height: `${Math.max(4, (day.count / maxSignups) * 100)}%` }}/><span>{new Intl.DateTimeFormat(undefined, { weekday: "narrow" }).format(new Date(`${day.day}T12:00:00`))}</span></div>)}</div><div className="admin-chart-caption">Daily signups, based on account creation time.</div></section>
      <section className="admin-panel"><div className="admin-panel-heading"><div><span>COLLABORATION</span><h2>Group activity</h2></div><small>Recent groups</small></div>{stats.group_activity.length ? <div className="admin-activity-list">{stats.group_activity.map((group, index) => <div className="admin-activity-row" key={`${group.name}-${index}`}><div className="admin-group-mark">{group.name.slice(0, 2).toUpperCase()}</div><div className="admin-activity-copy"><strong>{group.name}</strong><span>{number.format(group.members)} members · {number.format(group.messages_7d)} messages this week</span></div><MessageSquare size={15}/></div>)}</div> : <p className="admin-empty">Group activity will appear once students create groups.</p>}</section>
    </div>
    <div className="admin-bottom-grid">
      <section className="admin-panel"><div className="admin-panel-heading"><div><span>SHARED MATERIALS</span><h2>Storage use</h2></div><FileText size={17}/></div><div className="admin-storage-row"><span>Group attachments</span><strong>{number.format(stats.group_files)} files</strong><small>{prettyBytes(stats.group_file_bytes)}</small></div><div className="admin-storage-row"><span>Textbook PDFs</span><strong>{number.format(stats.textbook_pdfs)} files</strong><small>{prettyBytes(stats.textbook_bytes)}</small></div><div className="admin-storage-row"><span>Group memberships</span><strong>{number.format(stats.total_memberships)}</strong><small>across {number.format(stats.total_groups)} groups</small></div></section>
      <section className="admin-panel"><div className="admin-panel-heading"><div><span>ACADEMIC DATA</span><h2>Record status</h2></div><BookOpen size={17}/></div><div className="admin-record-total"><strong>{number.format(stats.academic_courses)}</strong><span>course records</span></div><div className="admin-status-line"><span><i className="verified-dot"/>Verified term records</span><strong>{number.format(stats.verified_academic_courses)}</strong></div><div className="admin-status-line"><span><i className="draft-dot"/>Draft term records</span><strong>{number.format(stats.draft_academic_courses)}</strong></div><p className="admin-privacy-note"><ShieldCheck size={13}/> Aggregate counts only. Student grades and private chat contents aren’t shown here.</p></section>
    </div>
    <div className="admin-footnote">This dashboard reports data stored in Colosseum’s Supabase project. It doesn’t measure students’ private synced workspaces or offline study activity.</div>
  </main>;
}

function Metric({ icon: Icon, label, value, note }: { icon: typeof UsersRound; label: string; value: number; note: string }) {
  return <article className="admin-metric"><div className="admin-metric-top"><span>{label}</span><Icon size={16}/></div><strong>{number.format(value)}</strong><small>{note}</small></article>;
}
