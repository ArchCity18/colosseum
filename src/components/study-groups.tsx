"use client";

import { ChangeEvent, DragEvent, FormEvent, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowLeft, ArrowRight, BookOpen, Check, CloudOff, FileText, Image as ImageIcon, Link2, LoaderCircle, MessageCircle, Paperclip, Plus, Send, ShieldCheck, Smile, UsersRound, X } from "lucide-react";
import { OFFLINE_DISABLED_REASON } from "@/lib/offline";
import { useOnline } from "@/components/offline-provider";
import { createClient } from "@/lib/supabase/client";
import { readWorkspace } from "@/lib/local-workspace";
import { groupAccessCopy, resolveGroupAccess, type GroupAccessKind } from "@/lib/group-access";
import { filterStudyItems } from "@/lib/study-search";
import { SectionLoading, StudySearch } from "@/components/study-search";

type Group = { id: string; name: string; description: string; course_code: string; created_at: string; role?: string };
type Reaction = { id: string; message_id: string; user_id: string; emoji: string };
type GroupMember = { user_id: string; role: string; display_name: string };
type ChatMessage = { id: string; group_id: string; sender_id: string; body: string; message_type: "chat" | "feedback"; attachment_path: string | null; attachment_name: string | null; attachment_mime_type: string | null; created_at: string; sender_name: string; attachment_url?: string };
const reactions = ["👍", "❤️", "💡"];
const maxAttachmentBytes = 50 * 1024 * 1024;

function subscribeToLocalGroups(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener("colosseum:workspace", onChange);
  return () => { window.removeEventListener("storage", onChange); window.removeEventListener("colosseum:workspace", onChange); };
}
function getLocalGroupCount() { return readWorkspace().groups.length; }

export function StudyGroups({ groupId, previewGroups }: { groupId?: string; previewGroups?: Group[] }) {
  return groupId ? <StudyGroupRoom groupId={groupId}/> : <StudyGroupIndex previewGroups={previewGroups}/>;
}

function StudyGroupIndex({ previewGroups }: { previewGroups?: Group[] }) {
  const online = useOnline();
  const router = useRouter();
  const [groups, setGroups] = useState<Group[]>(previewGroups ?? []);
  const localGroupCount = useSyncExternalStore(subscribeToLocalGroups, getLocalGroupCount, () => 0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(!previewGroups);
  const [showCreate, setShowCreate] = useState(false);
  const [showJoin, setShowJoin] = useState(false);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [groupQuery, setGroupQuery] = useState("");

  useEffect(() => {
    if (previewGroups) return; // sample groups for previews/tests; skips the fetch
    let active = true;
    void (async () => {
      try {
        const supabase = createClient();
        if (!supabase) { setError("Connect Supabase to use shared study groups."); return; }
        const { data: { user }, error: authError } = await supabase.auth.getUser();
        if (!active) return;
        if (authError || !user) {
          setError(navigator.onLine
            ? "We couldn’t verify your sign-in session. Sign out, sign back in, and try again."
            : "You&rsquo;re offline — study groups need a connection. Your decks, quizzes and chapters on this device still work.");
          return;
        }

        const { data: membershipRows, error: queryError } = await supabase.from("group_members").select("role, study_groups(id,name,description,course_code,created_at)").eq("user_id", user.id).order("joined_at", { ascending: false });
        if (!active) return;
        if (queryError) {
          const code = queryError.code ? ` (${queryError.code})` : "";
          const message = queryError.code === "42501"
            ? "Supabase denied permission to read your group memberships. Apply migration 0009_group_read_grants.sql, then check that the membership RLS policy in migration 0001 is present."
            : queryError.code === "PGRST200" || queryError.code === "PGRST201"
              ? "Supabase couldn’t connect memberships to group records. Refresh the API schema cache and confirm migration 0004 is applied."
              : queryError.code === "PGRST205" || queryError.code === "42P01" || queryError.code === "42703"
                ? "The Supabase group schema is missing or out of date. Apply migrations 0001, 0002, and 0004 through 0008 in order."
                : "We couldn’t load your study-group memberships from Supabase.";
          console.error("Study-group list query failed", { code: queryError.code });
          setGroups([]);
          setError(`${message}${code}`);
          return;
        }

        const rows = membershipRows ?? [];
        const missingGroupRows = rows.filter((row) => !row.study_groups).length;
        setGroups(rows.flatMap((row) => {
          const relation = row.study_groups as unknown as Group | null;
          return relation ? [{ ...relation, role: row.role }] : [];
        }));
        if (missingGroupRows) setError(`${missingGroupRows} membership record${missingGroupRows === 1 ? "" : "s"} exist, but Supabase hid the matching group record. Check the “members read groups” policy in migration 0001 and confirm the group creator membership exists.`);
      } catch {
        if (active) {
          setGroups([]);
          setError("Colosseum couldn’t reach Supabase. Check your connection and try loading the groups again.");
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [loadAttempt, previewGroups]);

  async function createGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const supabase = createClient();
    if (!supabase) return;
    setBusy(true); setError("");
    const { data, error: createError } = await supabase.rpc("create_study_group", {
      p_name: String(form.get("name") ?? "").trim(),
      p_description: String(form.get("description") ?? "").trim(),
      p_course_code: String(form.get("course_code") ?? "").trim(),
    });
    if (createError || !data) setError(createError?.message.includes("Could not find the function") ? "Group sharing needs the latest Supabase migration. Apply 0004_live_group_chat.sql, then refresh." : createError?.message || "Couldn’t create that group.");
    else {
      const created = data as { group_id: string; invite_code: string };
      sessionStorage.setItem("colosseum.pending-group-invite", JSON.stringify(created));
      router.push(`/groups/${created.group_id}`);
      router.refresh();
    }
    setBusy(false);
  }

  async function joinGroup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const supabase = createClient();
    if (!supabase) return;
    setBusy(true); setError("");
    const { data: group, error: joinError } = await supabase.rpc("join_study_group", { p_invite_code: String(form.get("invite_code") ?? "").trim() });
    if (joinError || !group) setError(joinError?.message || "That invitation code could not be used. Check it with the group admin.");
    else { router.push(`/groups/${group}`); router.refresh(); }
    setBusy(false);
  }

  return <section className="section-page study-groups-page">
    <Link href="/" className="back-link"><ArrowLeft size={14}/> Dashboard</Link>
    <div className="section-heading"><div className="section-icon"><UsersRound size={20}/></div><div><span className="panel-kicker">LEARN TOGETHER</span><h1>Study groups</h1></div><div className="section-heading-actions"><button className="button button-secondary" disabled={!online} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => { setShowJoin((value) => !value); setShowCreate(false); setError(""); }}>Join with code</button><button className="button button-primary" disabled={!online} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => { setShowCreate((value) => !value); setShowJoin(false); setError(""); }}><Plus size={15}/> Create group</button></div></div>
    <p className="section-description">A shared space to talk through class, trade useful links, and keep your group’s study material together.</p>
    {!online && <p className="offline-note" role="status"><CloudOff size={15}/><span><strong>Study groups need a connection.</strong> Creating, joining and messaging resume when you&rsquo;re back online; offline study from this device still works.</span></p>}
    {localGroupCount > 0 && <div className="group-legacy-note"><ShieldCheck size={15}/><span>You have {localGroupCount} older group{localGroupCount === 1 ? "" : "s"} from before shared rooms. They sync with your workspace but haven’t been moved into the shared group system; create a new group here to open a live room.</span></div>}
    {(showCreate || showJoin) && <div className="item-card group-form-card"><div className="item-card-top"><div><span className="panel-kicker">{showCreate ? "START A SPACE" : "JOIN YOUR CLASSMATES"}</span><h2>{showCreate ? "Create a study group" : "Join a study group"}</h2></div><button className="icon-button" onClick={() => { setShowCreate(false); setShowJoin(false); }} aria-label="Close form"><X size={17}/></button></div>{showCreate ? <form className="workflow-form" onSubmit={createGroup}><label className="workflow-field"><span>Group name</span><input name="name" required minLength={2} maxLength={100} placeholder="e.g. Biology study circle"/></label><label className="workflow-field"><span>Course code <small>(optional)</small></span><input name="course_code" maxLength={40} placeholder="e.g. BIO 204"/></label><label className="workflow-field"><span>What are you studying? <small>(optional)</small></span><textarea name="description" maxLength={500} rows={2} placeholder="A short note to help your classmates find the right group."/></label><button className="button button-primary" disabled={busy}>{busy ? <LoaderCircle className="group-spin" size={15}/> : <Plus size={15}/>} Create group</button></form> : <form className="workflow-form" onSubmit={joinGroup}><label className="workflow-field"><span>Invitation code</span><input name="invite_code" required minLength={16} maxLength={20} autoCapitalize="characters" placeholder="16-character code"/></label><button className="button button-primary" disabled={busy}>{busy ? <LoaderCircle className="group-spin" size={15}/> : <ArrowRight size={15}/>} Join group</button></form>}</div>}
    {error && (groups.length > 0 || showCreate || showJoin) && <div className="notice group-error" role="alert"><ShieldCheck size={15}/><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss"><X size={14}/></button></div>}
    {!loading && groups.length > 0 && <StudySearch label="Search study groups" placeholder="Search groups by name, course or description…" value={groupQuery} onChange={setGroupQuery} resultCount={filterStudyItems(groups, groupQuery, (group) => [group.name, group.course_code, group.description]).length} totalCount={groups.length} noun="group" />}
    {loading ? <SectionLoading label="Loading your study groups…" /> : groups.length ? (filterStudyItems(groups, groupQuery, (group) => [group.name, group.course_code, group.description]).length ? <div className="study-group-grid">{filterStudyItems(groups, groupQuery, (group) => [group.name, group.course_code, group.description]).map((group) => <Link href={`/groups/${group.id}`} className="item-card study-group-card" key={group.id}><div className="study-group-monogram">{group.name.slice(0, 2).toUpperCase()}</div><div className="study-group-card-main"><div className="study-group-title-row"><h2>{group.name}</h2><ArrowRight size={16}/></div><p>{group.description || "A shared space for your class."}</p><div className="study-group-meta">{group.course_code && <span><BookOpen size={12}/>{group.course_code}</span>}<span>{group.role === "admin" ? "Group admin" : "Member"}</span></div></div></Link>)}</div> : <div className="item-card group-empty"><span className="group-empty-icon"><MessageCircle size={19}/></span><h2>No groups match that search.</h2><p>Try a shorter group name or course code, or clear the search to see every group again.</p><div><button className="button button-secondary" onClick={() => setGroupQuery("")}>Clear search</button></div></div>) : error ? <div className="item-card group-load-error"><span className="group-empty-icon"><ShieldCheck size={18}/></span><h2>We couldn’t load your groups.</h2><p>{error}</p><button className="button button-secondary" onClick={() => { setError(""); setLoading(true); setLoadAttempt((attempt) => attempt + 1); }}><ArrowRight size={14}/> Try again</button></div> : <div className="item-card group-empty"><span className="group-empty-icon"><MessageCircle size={19}/></span><h2>Your group room is ready when you are.</h2><p>Create a group for your class or join classmates with an invitation code. Messages and files are visible only to group members.</p><div><button className="button button-primary" onClick={() => setShowCreate(true)}><Plus size={14}/> Create your first group</button><button className="button button-secondary" onClick={() => setShowJoin(true)}>Join with a code</button></div></div>}
  </section>;
}

function StudyGroupRoom({ groupId }: { groupId: string }) {
  const online = useOnline();
  const router = useRouter();
  const [group, setGroup] = useState<Group | null>(null);
  const [userId, setUserId] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [reactionRows, setReactionRows] = useState<Reaction[]>([]);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [inviteCode, setInviteCode] = useState("");
  const [body, setBody] = useState("");
  const [kind, setKind] = useState<"chat" | "feedback">("chat");
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [makingInvite, setMakingInvite] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [live, setLive] = useState(false);
  const [accessKind, setAccessKind] = useState<Exclude<GroupAccessKind, "member" | "owner-reconnect"> | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [joining, setJoining] = useState(false);
  const [messageLimit, setMessageLimit] = useState(100);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const signedUrlCache = useRef(new Map<string, { url: string; expiresAt: number }>());
  const bottomRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadMessages = useCallback(async (supabase: NonNullable<ReturnType<typeof createClient>>, limit = 100): Promise<ChatMessage[] | null> => {
    const { data, error: queryError } = await supabase.from("messages").select("id,group_id,sender_id,body,message_type,attachment_path,attachment_name,attachment_mime_type,created_at,sender:profiles!messages_sender_id_fkey(display_name)").eq("group_id", groupId).order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
    if (queryError) {
      const code = queryError.code ? ` (${queryError.code})` : "";
      const message = queryError.code === "42501"
        ? "Supabase denied permission to read group chat. Apply migration 0010_group_chat_read_grants.sql and confirm the group-member message policy is active."
        : queryError.code === "PGRST205" || queryError.code === "42P01" || queryError.code === "42703"
          ? "The live-chat table or columns are missing. Apply migration 0004_live_group_chat.sql in Supabase."
          : queryError.code === "PGRST200" || queryError.code === "PGRST201"
            ? "Supabase couldn’t find the sender profile relationship. Refresh the API schema cache and confirm migration 0001 is applied."
            : "We couldn’t load this group’s messages from Supabase.";
      console.error("Study-group message query failed", { code: queryError.code });
      setError(`${message}${code}`);
      return null;
    }
    setHasOlderMessages((data ?? []).length > limit);
    const rows = await Promise.all((data ?? []).slice(0, limit).map(async (row) => {
      const sender = row.sender as unknown as { display_name?: string } | null;
      let attachmentUrl: string | undefined;
      if (row.attachment_path) {
        const cached = signedUrlCache.current.get(row.attachment_path);
        if (cached && cached.expiresAt > Date.now()) {
          attachmentUrl = cached.url;
        } else {
          const { data: signed } = await supabase.storage.from("colosseum-resources").createSignedUrl(row.attachment_path, 3600);
          attachmentUrl = signed?.signedUrl;
          if (attachmentUrl) {
            signedUrlCache.current.set(row.attachment_path, { url: attachmentUrl, expiresAt: Date.now() + 55 * 60_000 });
          }
        }
      }
      return { ...row, sender_name: sender?.display_name?.trim() || "Classmate", attachment_url: attachmentUrl } as ChatMessage;
    }));
    const ordered = rows.reverse();
    setMessages(ordered);
    return ordered;
  }, [groupId]);

  const loadReactions = useCallback(async (supabase: NonNullable<ReturnType<typeof createClient>>, messageIds: string[]) => {
    if (!messageIds.length) { setReactionRows([]); return; }
    const { data, error } = await supabase.from("message_reactions").select("id,message_id,user_id,emoji").eq("group_id", groupId).in("message_id", messageIds);
    if (!error) setReactionRows((data ?? []) as Reaction[]);
  }, [groupId]);

  const refreshRoom = useCallback(async (supabase: NonNullable<ReturnType<typeof createClient>>, limit = 100) => {
    const rows = await loadMessages(supabase, limit);
    if (rows) await loadReactions(supabase, rows.map((row) => row.id));
  }, [loadMessages, loadReactions]);

  const loadMembers = useCallback(async (supabase: NonNullable<ReturnType<typeof createClient>>) => {
    const { data, error } = await supabase.from("group_members")
      .select("user_id,role,profiles(display_name)")
      .eq("group_id", groupId)
      .order("joined_at", { ascending: true });
    if (error) return;
    setMembers((data ?? []).map((row) => {
      const profile = row.profiles as unknown as { display_name?: string } | null;
      return { user_id: row.user_id, role: row.role, display_name: profile?.display_name?.trim() || "Classmate" };
    }));
  }, [groupId]);

  useEffect(() => {
    let active = true;
    let supabase: ReturnType<typeof createClient> = null;
    let channel: ReturnType<NonNullable<ReturnType<typeof createClient>>["channel"]> | null = null;
    void (async () => {
      await Promise.resolve();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(groupId)) {
        if (active) { setAccessKind("not-found"); setError(groupAccessCopy["not-found"].message); setLoading(false); }
        return;
      }
      const client = createClient();
      supabase = client;
      if (!client) { if (active) { setError("Connect Supabase to open a shared group room."); setLoading(false); } return; }
      const { data: userData, error: authError } = await client.auth.getUser();
      if (!active) return;
      if (authError || !userData.user) {
        setAccessKind("load-error");
        setError(groupAccessCopy["load-error"].message);
        setLoading(false);
        return;
      }
      const userId = userData.user.id;
      setUserId(userId);
      // Own membership only: filtering by user_id is essential — RLS lets a
      // member read the whole member list, and maybeSingle() over 2+ rows
      // errors to null, which locked owners out of their own groups.
      let [{ data: groupData, error: groupError }, { data: memberData, error: memberError }] = await Promise.all([
        client.from("study_groups").select("id,name,description,course_code,created_at,created_by").eq("id", groupId).maybeSingle(),
        client.from("group_members").select("user_id,role").eq("group_id", groupId).eq("user_id", userId).maybeSingle(),
      ]);
      if (!active) return;
      let healFailed = false;
      if (!memberData && !memberError) {
        // Owner self-heal: if this account created the group but its admin
        // membership row is missing, the server reconnects it. Non-creators
        // get an exception and fall through to the join state.
        const { error: healError } = await client.rpc("ensure_own_group_admin_membership", { p_group_id: groupId });
        healFailed = Boolean(healError);
        if (!healError) {
          [{ data: groupData, error: groupError }, { data: memberData, error: memberError }] = await Promise.all([
            client.from("study_groups").select("id,name,description,course_code,created_at,created_by").eq("id", groupId).maybeSingle(),
            client.from("group_members").select("user_id,role").eq("group_id", groupId).eq("user_id", userId).maybeSingle(),
          ]);
          if (!active) return;
          if (memberData) setNotice("Welcome back — your owner access to this group was reconnected.");
        }
      }
      const access = resolveGroupAccess({
        userId,
        group: groupData ? { id: groupData.id, created_by: (groupData as { created_by?: string }).created_by } : null,
        ownMembership: memberData,
        loadFailed: Boolean(groupError || memberError || (healFailed && (groupData as { created_by?: string } | null)?.created_by === userId)),
      });
      if (access !== "member" || !groupData || !memberData) {
        const kind = access === "member" || access === "owner-reconnect" ? "not-found" : access;
        setAccessKind(kind);
        setError(groupAccessCopy[kind].message);
        setLoading(false);
        return;
      }
      setAccessKind(null);
      setGroup({ ...groupData, role: memberData.role } as Group);
      try {
        const pending = JSON.parse(sessionStorage.getItem("colosseum.pending-group-invite") || "null") as { group_id: string; invite_code: string } | null;
        if (pending?.group_id === groupId) { setInviteCode(pending.invite_code); sessionStorage.removeItem("colosseum.pending-group-invite"); }
      } catch { sessionStorage.removeItem("colosseum.pending-group-invite"); }
      channel = client.channel(`study-group:${groupId}`)
        .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter: `group_id=eq.${groupId}` }, () => { void refreshRoom(client, messageLimit); })
        .on("postgres_changes", { event: "*", schema: "public", table: "message_reactions", filter: `group_id=eq.${groupId}` }, () => { void refreshRoom(client, messageLimit); })
        .subscribe((status) => {
          if (!active) return;
          setLive(status === "SUBSCRIBED");
          if (status === "SUBSCRIBED") { void refreshRoom(client, messageLimit); }
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") setError("Live updates are reconnecting. You can still send messages; refresh if new ones don’t appear.");
        });
      await refreshRoom(client, messageLimit);
      await loadMembers(client);
      setLoading(false);
    })();
    return () => { active = false; if (channel && supabase) void supabase.removeChannel(channel); };
  }, [groupId, messageLimit, refreshRoom, loadMembers, loadAttempt]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: loading ? "instant" : "smooth", block: "end" }); }, [messages, loading]);

  async function changeMemberRole(memberId: string, role: string) {
    const supabase = createClient();
    if (!supabase) return;
    const { error: roleError } = await supabase.rpc("set_group_member_role", {
      p_group_id: groupId, p_user_id: memberId, p_role: role,
    });
    if (roleError) setError(roleError.message || "That member role could not be changed.");
    else { setNotice("Member role updated."); await loadMembers(supabase); }
  }

  async function leaveGroup() {
    if (!window.confirm("Leave this study group? You will need a new invitation code to rejoin.")) return;
    const supabase = createClient(); if (!supabase) return;
    const { error: leaveError } = await supabase.rpc("leave_study_group", { p_group_id: groupId });
    if (leaveError) setError(leaveError.message || "You could not leave this group.");
    else router.replace("/groups");
  }
  async function removeMember(memberId: string, name: string) {
    if (!window.confirm(`Remove ${name} from this group?`)) return;
    const supabase = createClient(); if (!supabase) return;
    const { error: removeError } = await supabase.rpc("remove_group_member", { p_group_id: groupId, p_user_id: memberId });
    if (removeError) setError(removeError.message || "That member could not be removed.");
    else { setNotice("Member removed."); await loadMembers(supabase); }
  }

  async function issueInvite() {
    const supabase = createClient();
    if (!supabase) return;
    setMakingInvite(true); setError("");
    const { data, error: inviteError } = await supabase.rpc("create_group_invite", { p_group_id: groupId });
    if (inviteError || !data) setError(inviteError?.message || "Only the group admin can make an invitation code.");
    else setInviteCode(String(data));
    setMakingInvite(false);
  }

  async function revokeInvites() {
    if (!window.confirm("Revoke every outstanding invite code for this group? Classmates who already joined keep their access.")) return;
    const supabase = createClient();
    if (!supabase) return;
    const { error: revokeError } = await supabase.rpc("revoke_group_invites", { p_group_id: groupId });
    if (revokeError) setError("Invite codes could not be revoked. Apply the latest database migration, then try again.");
    else { setInviteCode(""); setNotice("All outstanding invite codes for this group have been revoked."); }
  }

  async function copyInvite() {
    if (!inviteCode) return;
    await navigator.clipboard.writeText(inviteCode);
    setNotice("Invitation code copied. It can be used for 30 days; share it with classmates you trust.");
  }

  function acceptFile(selected: File | null) {
    setError("");
    if (!selected) { setFile(null); return; }
    if (!(["application/pdf", "image/png", "image/jpeg", "image/webp"].includes(selected.type))) { setError("Choose a PDF, PNG, JPEG, or WebP image."); return; }
    if (selected.size > maxAttachmentBytes) { setError("Files can be up to 50 MB."); return; }
    setFile(selected);
  }

  function onFileChange(event: ChangeEvent<HTMLInputElement>) { acceptFile(event.target.files?.[0] ?? null); event.target.value = ""; }
  function onDrop(event: DragEvent<HTMLFormElement>) { event.preventDefault(); setDragging(false); acceptFile(event.dataTransfer.files?.[0] ?? null); }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanBody = body.trim();
    if (!cleanBody && !file) return;
    const supabase = createClient();
    if (!supabase || !userId) return;
    setSending(true); setError("");
    let storagePath: string | null = null;
    let attachmentName: string | null = null;
    let attachmentMime: string | null = null;
    let attachmentSize: number | null = null;
    if (file) {
      const safeName = file.name.normalize("NFKD").replace(/[^a-zA-Z0-9._-]/g, "_").slice(-100) || "shared-file";
      storagePath = `${groupId}/${userId}/${crypto.randomUUID()}-${safeName}`;
      const { error: uploadError } = await supabase.storage.from("colosseum-resources").upload(storagePath, file, { contentType: file.type, cacheControl: "3600", upsert: false });
      if (uploadError) { setError(uploadError.message.includes("row-level security") ? "Your account may not be a member of this group. Ask an admin for an invitation." : "The file couldn’t upload. Check your connection and try again."); setSending(false); return; }
      attachmentName = safeName; attachmentMime = file.type; attachmentSize = file.size;
    }
    const { error: insertError } = await supabase.from("messages").insert({
      group_id: groupId, sender_id: userId, body: cleanBody, message_type: kind,
      attachment_path: storagePath, attachment_name: attachmentName,
      attachment_mime_type: attachmentMime, attachment_byte_size: attachmentSize,
    });
    if (insertError) {
      if (storagePath) await supabase.storage.from("colosseum-resources").remove([storagePath]);
      setError("Your message didn’t send. Please try again.");
    } else { setBody(""); setFile(null); setKind("chat"); if (live) void refreshRoom(supabase, messageLimit); }
    setSending(false);
  }

  async function toggleReaction(messageId: string, emoji: string) {
    const supabase = createClient();
    if (!supabase || !userId) return;
    const existing = reactionRows.find((reaction) => reaction.message_id === messageId && reaction.user_id === userId && reaction.emoji === emoji);
    const result = existing
      ? await supabase.from("message_reactions").delete().eq("id", existing.id)
      : await supabase.from("message_reactions").insert({ group_id: groupId, message_id: messageId, user_id: userId, emoji });
    if (result.error) setError("That reaction couldn’t be saved. Refresh and try again.");
    else void refreshRoom(supabase, messageLimit);
  }

  async function joinWithCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const supabase = createClient();
    if (!supabase) return;
    setJoining(true);
    const form = new FormData(event.currentTarget);
    const { data: joinedId, error: joinError } = await supabase.rpc("join_study_group", { p_invite_code: String(form.get("invite_code") ?? "").trim() });
    setJoining(false);
    if (joinError) { setError(joinError.message || "That invitation code could not be used. Check it with the group admin."); return; }
    if (joinedId && String(joinedId) !== groupId) { router.replace(`/groups/${joinedId}`); return; }
    setError("");
    setAccessKind(null);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }

  const countsByMessage = useMemo(() => {
    const values = new Map<string, Reaction[]>();
    for (const reaction of reactionRows) values.set(reaction.message_id, [...(values.get(reaction.message_id) ?? []), reaction]);
    return values;
  }, [reactionRows]);

  if (!loading && !group) return <section className="section-page group-room-page">
    <Link href="/groups" className="back-link"><ArrowLeft size={14}/> All study groups</Link>
    <div className="group-room-unavailable"><ShieldCheck size={22}/><h1>{accessKind ? groupAccessCopy[accessKind].title : "This group room isn’t available"}</h1><p>{error || "We couldn’t find this group in your account."}</p>
    {accessKind === "load-error"
      ? <button className="button button-primary" onClick={() => { setError(""); setAccessKind(null); setLoading(true); setLoadAttempt((attempt) => attempt + 1); }}>Try again</button>
      : <form className="workflow-form group-join-form" onSubmit={joinWithCode}><label className="workflow-field"><span>Invitation code</span><input name="invite_code" required minLength={16} maxLength={20} autoCapitalize="characters" placeholder="16-character code"/></label><button className="button button-primary" disabled={joining}>{joining ? <LoaderCircle size={15} className="group-spin"/> : <ArrowRight size={15}/>} Join this group</button></form>}
    <Link href="/groups" className="button button-secondary"><ArrowLeft size={14}/> Back to study groups</Link></div>
  </section>;

  return <section className="section-page group-room-page">
    <Link href="/groups" className="back-link"><ArrowLeft size={14}/> All study groups</Link>
    <div className="section-heading group-room-heading"><div className="section-icon"><UsersRound size={20}/></div><div><span className="panel-kicker">STUDY GROUP{group?.role === "admin" ? " · GROUP ADMIN" : ""}</span><h1>{group?.name ?? "Group room"}</h1><p>{group?.description || (group?.course_code ? group.course_code : "Your group’s shared room")}</p></div><div className="section-heading-actions"><span className={`room-live-status ${live ? "is-live" : ""}`}><i/>{live ? "Live" : "Connecting"}</span>{group?.role === "admin" ? <><button className="button button-secondary" onClick={() => inviteCode ? void copyInvite() : void issueInvite()} disabled={makingInvite}>{makingInvite ? <LoaderCircle size={14} className="group-spin"/> : <UsersRound size={14}/>} {inviteCode ? "Copy invite" : "Invite classmates"}</button><button className="button button-secondary" onClick={() => void revokeInvites()}>Revoke invites</button></> : <span className="group-admin-note">Ask a group admin for an invite code.</span>}</div></div>
    {inviteCode && <div className="group-invite-ready"><span>Share this code with your classmates <small>It expires in 30 days and can be used up to 100 times.</small></span><strong>{inviteCode.match(/.{1,4}/g)?.join(" ")}</strong><button className="icon-button" onClick={() => void copyInvite()} aria-label="Copy invite code"><Check size={16}/></button></div>}
    {error && <div className="notice group-error" role="alert"><ShieldCheck size={15}/><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss"><X size={14}/></button></div>}
    {notice && <div className="notice group-error" role="status"><Check size={15}/><span>{notice}</span><button onClick={() => setNotice("")} aria-label="Dismiss"><X size={14}/></button></div>}
    {members.length > 0 && <details className="group-members-panel"><summary><strong>Members ({members.length})</strong><span>Who can read and post here</span></summary><div className="group-members-body"><button type="button" className="subtle-button" onClick={() => void leaveGroup()}>Leave group</button><div className="group-members-list">{members.map((member) => <span className="group-member-chip" key={member.user_id}>{member.user_id === userId ? "You" : member.display_name}{group?.role === "admin" && member.user_id !== userId ? <><select aria-label={`Role for ${member.display_name}`} value={member.role} onChange={(event) => void changeMemberRole(member.user_id, event.target.value)}><option value="student">Student</option><option value="moderator">Moderator</option><option value="admin">Admin</option></select><button type="button" className="subtle-button" aria-label={`Remove ${member.display_name}`} onClick={() => void removeMember(member.user_id, member.display_name)}>Remove</button></> : <small>{member.role}</small>}</span>)}</div></div></details>}
    <div className={`group-chat-panel ${dragging ? "is-dragging" : ""}`} onDragEnter={(event) => { event.preventDefault(); setDragging(true); }} onDragOver={(event) => event.preventDefault()} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}>
      <div className="group-chat-topline"><div><MessageCircle size={15}/><strong>Group conversation</strong><span>Messages and files are shared with group members.</span></div><span className="group-chat-count">{messages.length ? `Showing ${messages.length}` : "A fresh start"}</span></div>
      {hasOlderMessages && <div className="group-load-older"><button className="button button-secondary" onClick={() => { const nextLimit = messageLimit + 100; setMessageLimit(nextLimit); const supabase = createClient(); if (supabase) void refreshRoom(supabase, nextLimit); }}>Load older messages</button></div>}
      <div className="group-chat-feed" aria-live="polite">
        {loading ? <div className="group-chat-empty"><LoaderCircle className="group-spin" size={19}/><span>Opening your group room…</span></div> : messages.length ? messages.map((message) => <article className={`group-message ${message.sender_id === userId ? "mine" : ""}`} key={message.id}><div className="group-message-avatar">{message.sender_name.slice(0, 1).toUpperCase()}</div><div className="group-message-content"><div className="group-message-meta"><strong>{message.sender_id === userId ? "You" : message.sender_name}</strong>{message.message_type === "feedback" && <span className="feedback-tag"><Smile size={11}/> Feedback</span>}<time dateTime={message.created_at}>{new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(message.created_at))}</time></div>{message.body && <MessageBody body={message.body}/ >}{message.attachment_path && <Attachment message={message}/>}<div className="group-reactions">{reactions.map((emoji) => { const own = (countsByMessage.get(message.id) ?? []).some((reaction) => reaction.user_id === userId && reaction.emoji === emoji); const count = (countsByMessage.get(message.id) ?? []).filter((reaction) => reaction.emoji === emoji).length; return <button type="button" key={emoji} aria-pressed={own} className={own ? "reaction-selected" : ""} aria-label={`${count} ${emoji} reactions${own ? ", including yours" : ""}`} onClick={() => void toggleReaction(message.id, emoji)}>{emoji}{count > 0 && <span>{count}</span>}</button>; })}</div></div></article>) : <div className="group-chat-empty"><span className="group-empty-icon"><MessageCircle size={20}/></span><strong>Start the conversation.</strong><span>Ask a question, share a useful link, or drop in a reading for everyone.</span></div>}
        <div ref={bottomRef}/>
      </div>
      {dragging && <div className="group-drop-overlay"><Paperclip size={20}/>Drop a PDF or image to share it</div>}
      <form className="group-composer" onSubmit={sendMessage} onDrop={onDrop} onDragOver={(event) => event.preventDefault()}>
        <div className="group-composer-toolbar"><div className="group-kind-switch" role="group" aria-label="Message type"><button type="button" aria-pressed={kind === "chat"} className={kind === "chat" ? "selected" : ""} onClick={() => setKind("chat")}>Message</button><button type="button" aria-pressed={kind === "feedback"} className={kind === "feedback" ? "selected" : ""} onClick={() => setKind("feedback")}><Smile size={13}/> Feedback</button></div><span>Enter to send · Shift + Enter for a new line</span></div>
        {file && <div className="group-file-chip">{file.type.startsWith("image/") ? <ImageIcon size={14}/> : <FileText size={14}/>}<span>{file.name} · {formatFileSize(file.size)}</span><button type="button" onClick={() => setFile(null)} aria-label="Remove attached file"><X size={14}/></button></div>}
        <textarea value={body} onChange={(event) => setBody(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} maxLength={10000} rows={3} placeholder={kind === "feedback" ? "Share a thought or suggestion with the group…" : "Write a message or paste a link…"} aria-label="Write a group message"/>
        <div className="group-composer-bottom"><input ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg,image/webp,.pdf,.png,.jpg,.jpeg,.webp" hidden onChange={onFileChange}/><button type="button" className="group-attach-button" disabled={!online} title={!online ? OFFLINE_DISABLED_REASON : undefined} onClick={() => fileRef.current?.click()} aria-label="Attach a PDF or image"><Paperclip size={16}/><span>Attach</span></button><small>PDF or image · up to 50 MB</small><button className="button button-primary group-send-button" disabled={!online || sending || (!body.trim() && !file)} title={!online ? OFFLINE_DISABLED_REASON : undefined}>{sending ? <LoaderCircle size={15} className="group-spin"/> : <Send size={15}/>} Send</button></div>
      </form>
    </div>
    <div className="group-room-privacy"><ShieldCheck size={14}/><span>Only members of this group can read its messages and download shared files. Links open in a new tab.</span></div>
  </section>;
}

function MessageBody({ body }: { body: string }) {
  const urlPattern = /(https?:\/\/[^\s<]+)/g;
  return <p className="group-message-body">{body.split(urlPattern).map((part, index) => {
    if (!/^https?:\/\//i.test(part)) return <span key={index}>{part}</span>;
    const punctuation = part.match(/[.,!?;:)]*$/)?.[0] ?? "";
    const url = punctuation ? part.slice(0, -punctuation.length) : part;
    try { const parsed = new URL(url); if (!["http:", "https:"].includes(parsed.protocol)) return <span key={index}>{part}</span>; }
    catch { return <span key={index}>{part}</span>; }
    return <span key={index}><a href={url} target="_blank" rel="noopener noreferrer"><Link2 size={12}/>{url}</a>{punctuation}</span>;
  })}</p>;
}

function Attachment({ message }: { message: ChatMessage }) {
  if (!message.attachment_url || !message.attachment_name) return <div className="group-attachment-unavailable"><FileText size={15}/>Shared file unavailable</div>;
  if (message.attachment_mime_type?.startsWith("image/")) return <a className="group-image-attachment" href={message.attachment_url} target="_blank" rel="noopener noreferrer">{/* eslint-disable-next-line @next/next/no-img-element -- signed Supabase URLs have a project-specific host */}
<img src={message.attachment_url} alt={message.attachment_name}/><span>{message.attachment_name}</span></a>;
  return <a className="group-pdf-attachment" href={message.attachment_url} target="_blank" rel="noopener noreferrer"><FileText size={17}/><span><strong>{message.attachment_name}</strong><small>PDF · Open in a new tab</small></span><ArrowDown size={15}/></a>;
}

function formatFileSize(bytes: number) { return bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`; }
