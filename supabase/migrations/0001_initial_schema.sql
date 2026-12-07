-- Colosseum core schema. Apply with Supabase CLI: supabase db push
create extension if not exists pgcrypto;
create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create type public.group_role as enum ('admin','moderator','student');
create type public.record_status as enum ('draft','verified');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  avatar_path text,
  institution_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.study_groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 2 and 100),
  description text not null default '',
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);
create table public.group_members (
  group_id uuid not null references public.study_groups(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role public.group_role not null default 'student',
  joined_at timestamptz not null default now(),
  primary key(group_id,user_id)
);
create table public.group_invites (
  id uuid primary key default gen_random_uuid(), group_id uuid not null references public.study_groups(id) on delete cascade,
  token_hash text not null unique, created_by uuid not null references public.profiles(id), expires_at timestamptz not null,
  max_uses integer not null default 1 check(max_uses > 0), uses integer not null default 0 check(uses >= 0),
  created_at timestamptz not null default now()
);
create table public.courses (
  id uuid primary key default gen_random_uuid(), group_id uuid not null references public.study_groups(id) on delete cascade,
  name text not null, code text, description text not null default '', created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);
create table public.resources (
  id uuid primary key default gen_random_uuid(), group_id uuid not null references public.study_groups(id) on delete cascade,
  course_id uuid references public.courses(id) on delete set null, uploader_id uuid not null references public.profiles(id),
  name text not null, storage_path text not null unique, mime_type text not null, byte_size bigint not null check(byte_size > 0),
  description text not null default '', created_at timestamptz not null default now()
);
create table public.messages (
  id uuid primary key default gen_random_uuid(), group_id uuid not null references public.study_groups(id) on delete cascade,
  sender_id uuid not null references public.profiles(id), body text not null check(length(body) between 1 and 10000),
  pinned_at timestamptz, created_at timestamptz not null default now()
);
create table public.flashcard_decks (
  id uuid primary key default gen_random_uuid(), group_id uuid references public.study_groups(id) on delete cascade,
  owner_id uuid not null references public.profiles(id), course_id uuid references public.courses(id) on delete set null,
  title text not null, is_shared boolean not null default false, created_at timestamptz not null default now()
);
create table public.flashcards (
  id uuid primary key default gen_random_uuid(), deck_id uuid not null references public.flashcard_decks(id) on delete cascade,
  front text not null, back text not null, created_at timestamptz not null default now()
);
create table public.flashcard_reviews (
  id uuid primary key default gen_random_uuid(), flashcard_id uuid not null references public.flashcards(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade, rating smallint not null check(rating between 0 and 3),
  reviewed_at timestamptz not null default now(), next_review_at timestamptz, interval_days integer not null default 0
);
create table public.quizzes (
  id uuid primary key default gen_random_uuid(), group_id uuid references public.study_groups(id) on delete cascade,
  owner_id uuid not null references public.profiles(id), course_id uuid references public.courses(id) on delete set null,
  title text not null, origin text not null default 'student' check(origin in ('student','ai_generated','lecturer_provided')),
  is_shared boolean not null default false, created_at timestamptz not null default now()
);
create table public.questions (
  id uuid primary key default gen_random_uuid(), quiz_id uuid not null references public.quizzes(id) on delete cascade,
  prompt text not null, question_type text not null check(question_type in ('multiple_choice','true_false','short_answer')),
  options jsonb not null default '[]', answer_key jsonb not null, explanation text not null default '', position integer not null default 0
);
create table public.quiz_attempts (
  id uuid primary key default gen_random_uuid(), quiz_id uuid not null references public.quizzes(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade, score numeric(6,3), started_at timestamptz not null default now(), completed_at timestamptz
);
create table public.quiz_answers (
  id uuid primary key default gen_random_uuid(), attempt_id uuid not null references public.quiz_attempts(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade, answer jsonb not null, is_correct boolean,
  unique(attempt_id,question_id)
);

-- Academic intelligence is intentionally separate from shared group courses/resources.
create table public.academic_institutions (
  id uuid primary key default gen_random_uuid(), name text not null unique, grading_scheme jsonb not null default '{}', created_at timestamptz not null default now()
);
alter table public.profiles add constraint profiles_institution_fk foreign key(institution_id) references public.academic_institutions(id) on delete set null;
create table public.academic_terms (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  institution_id uuid references public.academic_institutions(id), label text not null, starts_on date, ends_on date,
  status public.record_status not null default 'draft', created_at timestamptz not null default now(), unique(user_id,label)
);
create table public.academic_courses (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  term_id uuid not null references public.academic_terms(id) on delete cascade, code text not null default '', name text not null,
  credits numeric(6,2) not null check(credits > 0), grade text, grade_points numeric(6,3) check(grade_points >= 0),
  is_included boolean not null default true, source_confidence numeric(4,3), created_at timestamptz not null default now()
);
create table public.academic_goals (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  target_cgpa numeric(6,3) not null, target_date date, assumptions jsonb not null default '{}', created_at timestamptz not null default now()
);
create table public.academic_analyses (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  input_snapshot jsonb not null, report jsonb not null, created_at timestamptz not null default now()
);
create table public.academic_recommendations (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  analysis_id uuid references public.academic_analyses(id) on delete set null, title text not null, detail text not null,
  evidence jsonb not null default '[]', due_at timestamptz, converted_task_id uuid, created_at timestamptz not null default now()
);
create table public.study_tasks (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  group_id uuid references public.study_groups(id) on delete set null, course_id uuid references public.courses(id) on delete set null,
  title text not null, due_at timestamptz, completed_at timestamptz, source text not null default 'manual', created_at timestamptz not null default now()
);
alter table public.academic_recommendations add constraint recommendation_task_fk foreign key(converted_task_id) references public.study_tasks(id) on delete set null;
create table public.study_sessions (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  course_id uuid references public.courses(id) on delete set null, started_at timestamptz not null, ended_at timestamptz,
  notes text, created_at timestamptz not null default now()
);
create table public.documents (
  id uuid primary key default gen_random_uuid(), owner_id uuid not null references public.profiles(id) on delete cascade,
  group_id uuid references public.study_groups(id) on delete cascade, storage_path text not null unique, name text not null,
  processing_status text not null default 'pending' check(processing_status in ('pending','processing','completed','failed')),
  created_at timestamptz not null default now()
);
create table public.document_chunks (
  id uuid primary key default gen_random_uuid(), document_id uuid not null references public.documents(id) on delete cascade,
  content text not null, page_number integer, section text, embedding vector(768), created_at timestamptz not null default now()
);
create table public.ai_usage_records (
  id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id) on delete cascade,
  feature text not null, input_tokens integer not null default 0, output_tokens integer not null default 0, created_at timestamptz not null default now()
);

create index messages_group_created_idx on public.messages(group_id,created_at desc);
create index resources_group_created_idx on public.resources(group_id,created_at desc);
create index academic_terms_user_idx on public.academic_terms(user_id,starts_on);
create index academic_courses_term_idx on public.academic_courses(term_id);
create index quiz_attempts_user_idx on public.quiz_attempts(user_id,started_at desc);
create index flashcard_reviews_due_idx on public.flashcard_reviews(user_id,next_review_at);

-- RLS helpers. SECURITY DEFINER avoids recursive membership policies; execution is limited to authenticated users.
create or replace function public.is_group_member(target_group uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.group_members gm where gm.group_id=target_group and gm.user_id=(select auth.uid()))
$$;
create or replace function public.group_role_for(target_group uuid) returns public.group_role
language sql stable security definer set search_path = '' as $$
  select gm.role from public.group_members gm where gm.group_id=target_group and gm.user_id=(select auth.uid())
$$;
revoke all on function public.is_group_member(uuid) from public;
revoke all on function public.group_role_for(uuid) from public;
grant execute on function public.is_group_member(uuid), public.group_role_for(uuid) to authenticated;

create or replace function public.protect_last_group_admin() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.role='admin' and (tg_op='DELETE' or new.role<>'admin') and not exists (
    select 1 from public.group_members gm where gm.group_id=old.group_id and gm.role='admin' and gm.user_id<>old.user_id
  ) then raise exception 'A group must retain at least one administrator'; end if;
  return case when tg_op='DELETE' then old else new end;
end $$;
create trigger protect_last_group_admin_trigger before update or delete on public.group_members
for each row execute function public.protect_last_group_admin();

alter table public.profiles enable row level security;
alter table public.study_groups enable row level security;
alter table public.group_members enable row level security;
alter table public.group_invites enable row level security;
alter table public.courses enable row level security;
alter table public.resources enable row level security;
alter table public.messages enable row level security;
alter table public.flashcard_decks enable row level security;
alter table public.flashcards enable row level security;
alter table public.flashcard_reviews enable row level security;
alter table public.quizzes enable row level security;
alter table public.questions enable row level security;
alter table public.quiz_attempts enable row level security;
alter table public.quiz_answers enable row level security;
alter table public.academic_institutions enable row level security;
alter table public.academic_terms enable row level security;
alter table public.academic_courses enable row level security;
alter table public.academic_goals enable row level security;
alter table public.academic_analyses enable row level security;
alter table public.academic_recommendations enable row level security;
alter table public.study_tasks enable row level security;
alter table public.study_sessions enable row level security;
alter table public.documents enable row level security;
alter table public.document_chunks enable row level security;
alter table public.ai_usage_records enable row level security;

create policy "profiles readable by signed in users" on public.profiles for select to authenticated using(true);
create policy "users update own profile" on public.profiles for update to authenticated using(id=(select auth.uid())) with check(id=(select auth.uid()));
create policy "users create own profile" on public.profiles for insert to authenticated with check(id=(select auth.uid()));
create policy "members read groups" on public.study_groups for select to authenticated using(public.is_group_member(id));
create policy "signed in users create groups" on public.study_groups for insert to authenticated with check(created_by=(select auth.uid()));
create policy "admins update groups" on public.study_groups for update to authenticated using(public.group_role_for(id)='admin') with check(public.group_role_for(id)='admin');
create policy "admins delete groups" on public.study_groups for delete to authenticated using(public.group_role_for(id)='admin');
create policy "members read member list" on public.group_members for select to authenticated using(public.is_group_member(group_id));
create policy "admins add members" on public.group_members for insert to authenticated with check(public.group_role_for(group_id)='admin' or (user_id=(select auth.uid()) and role='admin' and exists(select 1 from public.study_groups sg where sg.id=group_id and sg.created_by=(select auth.uid()))));
create policy "admins manage members" on public.group_members for update to authenticated using(public.group_role_for(group_id)='admin') with check(public.group_role_for(group_id)='admin');
create policy "admins remove members" on public.group_members for delete to authenticated using(public.group_role_for(group_id)='admin' or user_id=(select auth.uid()));
create policy "admins manage invites" on public.group_invites for all to authenticated using(public.group_role_for(group_id)='admin') with check(public.group_role_for(group_id)='admin' and created_by=(select auth.uid()));
create policy "members read courses" on public.courses for select to authenticated using(public.is_group_member(group_id));
create policy "members create courses" on public.courses for insert to authenticated with check(public.is_group_member(group_id) and created_by=(select auth.uid()));
create policy "moderators manage courses" on public.courses for update to authenticated using(public.group_role_for(group_id) in ('admin','moderator')) with check(public.group_role_for(group_id) in ('admin','moderator'));
create policy "admins delete courses" on public.courses for delete to authenticated using(public.group_role_for(group_id)='admin');
create policy "members read resources" on public.resources for select to authenticated using(public.is_group_member(group_id));
create policy "members add resources" on public.resources for insert to authenticated with check(public.is_group_member(group_id) and uploader_id=(select auth.uid()));
create policy "owners or admins delete resources" on public.resources for delete to authenticated using(uploader_id=(select auth.uid()) or public.group_role_for(group_id)='admin');
create policy "members read messages" on public.messages for select to authenticated using(public.is_group_member(group_id));
create policy "members send messages" on public.messages for insert to authenticated with check(public.is_group_member(group_id) and sender_id=(select auth.uid()));
create policy "authors or moderators update messages" on public.messages for update to authenticated using(sender_id=(select auth.uid()) or public.group_role_for(group_id) in ('admin','moderator')) with check(public.is_group_member(group_id));
create policy "authors or moderators delete messages" on public.messages for delete to authenticated using(sender_id=(select auth.uid()) or public.group_role_for(group_id) in ('admin','moderator'));
create policy "owners or group members read decks" on public.flashcard_decks for select to authenticated using(owner_id=(select auth.uid()) or (is_shared and group_id is not null and public.is_group_member(group_id)));
create policy "users create decks" on public.flashcard_decks for insert to authenticated with check(owner_id=(select auth.uid()) and (group_id is null or public.is_group_member(group_id)));
create policy "owners manage decks" on public.flashcard_decks for update to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create policy "owners delete decks" on public.flashcard_decks for delete to authenticated using(owner_id=(select auth.uid()));
create policy "read accessible flashcards" on public.flashcards for select to authenticated using(exists(select 1 from public.flashcard_decks d where d.id=deck_id and (d.owner_id=(select auth.uid()) or (d.is_shared and d.group_id is not null and public.is_group_member(d.group_id)))));
create policy "owners manage flashcards" on public.flashcards for all to authenticated using(exists(select 1 from public.flashcard_decks d where d.id=deck_id and d.owner_id=(select auth.uid()))) with check(exists(select 1 from public.flashcard_decks d where d.id=deck_id and d.owner_id=(select auth.uid())));
create policy "users manage own reviews" on public.flashcard_reviews for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "read accessible quizzes" on public.quizzes for select to authenticated using(owner_id=(select auth.uid()) or (is_shared and group_id is not null and public.is_group_member(group_id)));
create policy "users create quizzes" on public.quizzes for insert to authenticated with check(owner_id=(select auth.uid()) and (group_id is null or public.is_group_member(group_id)));
create policy "owners manage quizzes" on public.quizzes for update to authenticated using(owner_id=(select auth.uid())) with check(owner_id=(select auth.uid()));
create policy "owners delete quizzes" on public.quizzes for delete to authenticated using(owner_id=(select auth.uid()));
create policy "read accessible questions" on public.questions for select to authenticated using(exists(select 1 from public.quizzes q where q.id=quiz_id and (q.owner_id=(select auth.uid()) or (q.is_shared and q.group_id is not null and public.is_group_member(q.group_id)))));
create policy "quiz owners manage questions" on public.questions for all to authenticated using(exists(select 1 from public.quizzes q where q.id=quiz_id and q.owner_id=(select auth.uid()))) with check(exists(select 1 from public.quizzes q where q.id=quiz_id and q.owner_id=(select auth.uid())));
create policy "attempt owners manage attempts" on public.quiz_attempts for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()) and exists(select 1 from public.quizzes q where q.id=quiz_id and (q.owner_id=(select auth.uid()) or (q.is_shared and q.group_id is not null and public.is_group_member(q.group_id)))));
create policy "attempt owners manage answers" on public.quiz_answers for all to authenticated using(exists(select 1 from public.quiz_attempts a where a.id=attempt_id and a.user_id=(select auth.uid()))) with check(exists(select 1 from public.quiz_attempts a where a.id=attempt_id and a.user_id=(select auth.uid())));
create policy "read institutions" on public.academic_institutions for select to authenticated using(true);
create policy "users own academic terms" on public.academic_terms for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "users own academic courses" on public.academic_courses for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()) and exists(select 1 from public.academic_terms t where t.id=term_id and t.user_id=(select auth.uid())));
create policy "users own goals" on public.academic_goals for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "users own analyses" on public.academic_analyses for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "users own recommendations" on public.academic_recommendations for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "users own tasks" on public.study_tasks for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()) and (group_id is null or public.is_group_member(group_id)));
create policy "users own sessions" on public.study_sessions for all to authenticated using(user_id=(select auth.uid())) with check(user_id=(select auth.uid()));
create policy "document owners and group members read" on public.documents for select to authenticated using(owner_id=(select auth.uid()) or (group_id is not null and public.is_group_member(group_id)));
create policy "users create own documents" on public.documents for insert to authenticated with check(owner_id=(select auth.uid()) and (group_id is null or public.is_group_member(group_id)));
create policy "document owners delete" on public.documents for delete to authenticated using(owner_id=(select auth.uid()));
create policy "read accessible chunks" on public.document_chunks for select to authenticated using(exists(select 1 from public.documents d where d.id=document_id and (d.owner_id=(select auth.uid()) or (d.group_id is not null and public.is_group_member(d.group_id)))));
create policy "document owners manage chunks" on public.document_chunks for all to authenticated using(exists(select 1 from public.documents d where d.id=document_id and d.owner_id=(select auth.uid()))) with check(exists(select 1 from public.documents d where d.id=document_id and d.owner_id=(select auth.uid())));
create policy "users own usage records" on public.ai_usage_records for select to authenticated using(user_id=(select auth.uid()));

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
  ('colosseum-resources','colosseum-resources',false,52428800,array['application/pdf','text/plain','image/png','image/jpeg','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.openxmlformats-officedocument.presentationml.presentation'])
on conflict(id) do nothing;
create policy "group members read group resources" on storage.objects for select to authenticated using(bucket_id='colosseum-resources' and public.is_group_member(((storage.foldername(name))[1])::uuid));
create policy "group members upload group resources" on storage.objects for insert to authenticated with check(bucket_id='colosseum-resources' and public.is_group_member(((storage.foldername(name))[1])::uuid) and (storage.foldername(name))[2]=(select auth.uid())::text);
create policy "owners or admins delete group resources" on storage.objects for delete to authenticated using(bucket_id='colosseum-resources' and ((storage.foldername(name))[2]=(select auth.uid())::text or public.group_role_for(((storage.foldername(name))[1])::uuid)='admin'));

create or replace function public.bootstrap_profile() returns trigger language plpgsql security definer set search_path = '' as $$
begin insert into public.profiles(id,display_name) values(new.id,coalesce(new.raw_user_meta_data->>'display_name','')); return new; end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.bootstrap_profile();
