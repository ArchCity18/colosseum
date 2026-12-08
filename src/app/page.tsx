import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowRight, BookOpen, CalendarDays, ChartNoAxesCombined, Clock3, Layers3, MessageSquare, Plus, ShieldCheck, Sparkles, UsersRound } from "lucide-react";
import { createClient } from "@/lib/supabase/server";

type Group = { id: string; name: string; description: string | null; created_at: string };
type Task = { id: string; title: string; due_at: string | null; completed_at: string | null };
type Activity = { id: string; body: string; created_at: string; study_groups: { name: string } | null };

function dateLabel(date: Date) { return new Intl.DateTimeFormat("en", { weekday: "long", month: "long", day: "numeric" }).format(date).toUpperCase(); }
function greetingLabel(date: Date, name: string) { const hour=date.getHours(); const greeting=hour<12?"Good morning":hour<17?"Good afternoon":"Good evening"; return `${greeting}, ${name}`; }
function shortDate(value: string | null) { return value ? new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(value)) : "No deadline"; }

export default async function Home() {
  const now = new Date();
  const supabase = await createClient();
  if (!supabase) redirect("/welcome");
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect("/welcome");
  let groups: Group[] = [];
  let tasks: Task[] = [];
  let activities: Activity[] = [];
  let courseCount = 0;
  let studyHours = 0;
  let flashcardMastery: number | null = null;
  let verifiedCgpa: number | null = null;
  let dataReady = false;
  let dataError = false;
  let greetingName = "";
  dataReady = true;
      greetingName = String(user.user_metadata?.display_name || user.email?.split("@")[0] || "").split(/[ ._-]/)[0];
      const [groupRows, taskRows, memberships] = await Promise.all([
        supabase.from("group_members").select("study_groups(id,name,description,created_at)").eq("user_id", user.id),
        supabase.from("study_tasks").select("id,title,due_at,completed_at").eq("user_id", user.id).is("completed_at", null).order("due_at", { ascending: true }).limit(4),
        supabase.from("group_members").select("group_id").eq("user_id", user.id),
      ]);
      const groupIds = [...new Set((memberships.data ?? []).map((row) => row.group_id))];
      const [{ data: activityData, error: activityError }, { count: courseTotal, error: courseError }, { data: academicRows, error: academicError }, { data: sessions, error: sessionError }, { data: reviews, error: reviewError }] = await Promise.all([
        groupIds.length ? supabase.from("messages").select("id,body,created_at,study_groups(name)").in("group_id", groupIds).order("created_at", { ascending: false }).limit(3) : Promise.resolve({ data: [], error: null }),
        groupIds.length ? supabase.from("courses").select("id", { count: "exact", head: true }).in("group_id", groupIds) : Promise.resolve({ count: 0, error: null }),
        supabase.from("academic_courses").select("credits,grade_points,is_included,academic_terms!inner(status)").eq("user_id", user.id).eq("academic_terms.status", "verified").not("grade_points", "is", null),
        supabase.from("study_sessions").select("started_at,ended_at").eq("user_id", user.id).not("ended_at", "is", null).gte("started_at", new Date(now.getTime()-30*24*60*60*1000).toISOString()).limit(500),
        supabase.from("flashcard_reviews").select("flashcard_id,rating,reviewed_at").eq("user_id", user.id).order("reviewed_at", { ascending: false }).limit(1000),
      ]);
      groups = ((groupRows.data ?? []) as unknown as { study_groups: Group | null }[]).flatMap((row) => row.study_groups ? [row.study_groups] : []).slice(0, 4);
      tasks = (taskRows.data ?? []) as Task[];
      activities = (activityData ?? []) as unknown as Activity[];
      courseCount = courseTotal ?? 0;
      const verifiedCourses = academicRows ?? [];
      const verifiedCredits = verifiedCourses.filter(row=>row.is_included).reduce((sum,row)=>sum+Number(row.credits),0);
      if(verifiedCredits) verifiedCgpa=verifiedCourses.filter(row=>row.is_included).reduce((sum,row)=>sum+Number(row.credits)*Number(row.grade_points),0)/verifiedCredits;
      studyHours=(sessions??[]).reduce((sum,row)=>sum+Math.max(0,new Date(row.ended_at as string).getTime()-new Date(row.started_at).getTime()),0)/3600000;
      const latestReviews=new Map<string,number>();
      for(const review of reviews??[]) if(!latestReviews.has(review.flashcard_id)) latestReviews.set(review.flashcard_id,review.rating);
      if(latestReviews.size) flashcardMastery=Math.round([...latestReviews.values()].filter(rating=>rating>=2).length/latestReviews.size*100);
      dataError = !!(groupRows.error || taskRows.error || memberships.error || activityError || courseError || academicError || sessionError || reviewError);

  return <>
    <section className="welcome-row home-hero"><div className="hero-copy"><div className="eyebrow"><span className="eyebrow-line"/>{greetingName?greetingLabel(now,greetingName):"YOUR SEMESTER, IN FOCUS"}<span className="hero-date">{dateLabel(now)}</span></div><h1>Make this semester<br/><span>count.</span></h1><p className="welcome-subtitle">Study with classmates, keep your materials close, and get a clearer view of how your courses are going.</p><div className="hero-actions"><Link className="button button-primary" href="/groups"><UsersRound size={16}/> Find or start a study group <ArrowRight size={15}/></Link><Link className="hero-secondary-link" href="/academic">Take a look at your grades <ArrowRight size={15}/></Link></div></div><div className="hero-aside"><div className="hero-system-row"><div className="hero-system-icon"><UsersRound size={17}/></div><div><span>LEARN TOGETHER</span><strong>Study with your people</strong><small>Groups · courses · resources</small></div></div><div className="hero-system-connector"/><div className="hero-system-row"><div className="hero-system-icon"><ChartNoAxesCombined size={17}/></div><div><span>SEE HOW YOU’RE DOING</span><strong>Understand your progress</strong><small>Private academic insight</small></div></div><p className="hero-aside-caption">ALL YOUR STUDY WORK, IN ONE PLACE</p></div></section>
    <section className="system-banner"><div className="system-icon"><ShieldCheck size={19}/></div><div className="system-copy"><strong>Your study space and academic record each have their own place.</strong><span>Groups and course materials help you learn together. Your results are kept private, so you decide what goes into your academic record.</span></div><Link href="/academic" className="text-link">View your academic record <ArrowRight size={15}/></Link></section>
    {dataError && <div role="status" className="notice"><ShieldCheck size={16}/><span>We couldn’t load some of your workspace just now. Please refresh to try again.</span></div>}
    {!supabase && <div role="status" className="notice"><ShieldCheck size={16}/><span>Your account isn’t connected yet, so this preview can’t load saved account data. You can still explore Colosseum.</span></div>}
    {supabase && !dataReady && <div role="status" className="notice"><ShieldCheck size={16}/><span>This is a preview of your workspace. <Link href="/login">Sign in</Link> to see your saved information.</span></div>}
    <section className="stat-grid"><article className="stat-card"><div className="stat-label"><span>ACTIVE COURSES</span><BookOpen size={16}/></div><div className="stat-value">{dataReady ? courseCount : "—"}<span className="stat-context">{dataReady ? " in your groups" : " connect to view"}</span></div><div className="stat-foot"><span>Group learning space</span><Link className="inline-arrow" href="/courses" aria-label="Open courses"><ArrowRight size={15}/></Link></div></article><article className="stat-card"><div className="stat-label"><span>STUDY ACTIVITY</span><Clock3 size={16}/></div><div className="stat-value">{dataReady?studyHours.toFixed(1):"—"}<span className="stat-context"> hrs / 30 days</span></div><div className="stat-foot"><span>Completed study sessions</span><Link className="inline-arrow" href="/planner" aria-label="Open planner"><ArrowRight size={15}/></Link></div></article><article className="stat-card"><div className="stat-label"><span>FLASHCARD MASTERY</span><Layers3 size={16}/></div><div className="stat-value">{dataReady&&flashcardMastery!==null?flashcardMastery:"—"}<span className="stat-context">{dataReady&&flashcardMastery!==null?"% retained":" no reviews yet"}</span></div><div className="stat-foot"><span>Latest ratings · Good or Easy</span><Link className="inline-arrow" href="/flashcards" aria-label="Open flashcards"><ArrowRight size={15}/></Link></div></article><Link className="stat-card gpa-card gpa-card-link" href="/academic#grade-summary"><div className="stat-label"><span>GPA &amp; CGPA</span><ChartNoAxesCombined size={16}/></div><div className="stat-value gpa-empty-value">{verifiedCgpa?.toFixed(2)??"—"}<span className="stat-context">{verifiedCgpa===null?" verified record needed":" verified CGPA"}</span></div><div className="stat-foot"><span>Private record · View Academic Intelligence</span><span className="inline-arrow" aria-hidden="true"><ArrowRight size={15}/></span></div></Link></section>
    <section className="content-grid"><div className="primary-column"><article className="panel groups-panel"><div className="panel-heading"><div><div className="panel-kicker">LEARN TOGETHER</div><h2>Your study groups</h2></div><Link className="subtle-button" href="/groups">All groups <ArrowRight size={14}/></Link></div>{dataReady && groups.length ? <div className="group-list">{groups.map((group) => <Link className="group-row group-row-link" href={`/groups/${group.id}`} key={group.id}><div className="group-monogram monogram-green">{group.name.slice(0,2).toUpperCase()}</div><div className="group-main"><div className="group-title">{group.name}</div><div className="group-sub"><span>{group.description || "Study group"}</span><i/><span>Created {shortDate(group.created_at)}</span></div><div className="group-bottom"><span className="group-activity"><UsersRound size={12}/> Shared group learning space</span></div></div><ArrowRight className="row-arrow" size={16}/></Link>)}</div> : <div className="empty-state compact-empty"><div className="empty-state-icon"><UsersRound size={18}/></div><strong>{dataReady ? "Your study groups will show up here." : "Learn better, together."}</strong><span>{dataReady ? "Create a group or join one with an invitation." : "Create a private space to study and share resources with classmates."}</span><Link className="button button-secondary" href="/groups"><Plus size={15}/> Explore study groups</Link></div>}<Link className="create-group" href="/groups"><Plus size={15}/> Create a study group</Link></article>
      <article className="panel performance-panel"><div className="panel-heading"><div><div className="panel-kicker">ACADEMIC INTELLIGENCE · PRIVATE</div><h2>Your results, in context.</h2><p className="panel-description">Add your grades to see your GPA and how it changes across terms.</p></div><Link className="subtle-button" href="/academic">View grades <ArrowRight size={14}/></Link></div><div className="academic-empty"><div className="academic-editorial"><span>YOUR GRADES, MADE CLEARER</span><strong>A GPA is a starting point.<br/>The details help you plan.</strong><i/></div><div className="empty-copy"><strong>See how your courses add up.</strong><span>Add results from your transcript to estimate your GPA, compare terms, and see how course credits affect your average. You can review every entry before using it.</span><Link className="button button-secondary" href="/academic"><Plus size={15}/> Add your results</Link><small>Your academic record stays private.</small></div></div></article></div>
      <div className="secondary-column"><article className="panel tasks-panel"><div className="panel-heading"><div><div className="panel-kicker">STAY ON TRACK</div><h2>Upcoming tasks</h2></div><Link className="subtle-button" href="/planner">Planner <ArrowRight size={14}/></Link></div>{dataReady && tasks.length ? <div className="task-list">{tasks.map((task) => <div className="task-row" key={task.id}><span className="task-check"/><div><strong>{task.title}</strong><span><i className="task-course green-dot"/> Study planner <i className="task-divider"/> {shortDate(task.due_at)}</span></div></div>)}</div> : <div className="empty-state side-empty"><CalendarDays size={19}/><span>{dataReady ? "No upcoming tasks." : "Your tasks will appear here."}</span></div>}<Link className="task-add" href="/planner"><Plus size={14}/> Add a task</Link></article>
      <article className="panel activity-panel"><div className="panel-heading"><div><div className="panel-kicker">IN YOUR LEARNING SPACE</div><h2>Recent activity</h2></div></div>{dataReady && activities.length ? <div className="activity-list">{activities.map((activity) => <div className="activity-row" key={activity.id}><div className="activity-icon activity-chat"><MessageSquare size={15}/></div><div><strong>{activity.study_groups?.name ?? "Study group"}</strong><span>{activity.body}</span><small>{shortDate(activity.created_at)}</small></div></div>)}</div> : <div className="empty-state side-empty"><MessageSquare size={19}/><span>Group messages and shared resources will appear here.</span></div>}</article>
      <article className="assistant-card"><div className="assistant-orb"><Sparkles size={18}/></div><div className="assistant-label">STUDY SUPPORT</div><h3>Need another explanation?</h3><p>Your study assistant is being set up. When it’s ready, it can help you work through ideas from your materials.</p><Link href="/assistant">See what’s available <ArrowRight size={15}/></Link></article>
    </div></section>
  </>;
}

