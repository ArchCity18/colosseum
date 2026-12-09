-- Enable the academic workspace to save a student's own records to Supabase.
-- Existing row-level security policies continue to scope every row to auth.uid().
alter table public.academic_courses add column if not exists client_id text;
alter table public.academic_courses add column if not exists course_status text not null default 'completed'
  check (course_status in ('completed', 'repeated', 'resit', 'withdrawn', 'incomplete'));
create unique index if not exists academic_courses_user_client_id_idx
  on public.academic_courses(user_id, client_id);

revoke all on table public.academic_terms, public.academic_courses, public.academic_goals from anon;
grant select, insert, update, delete on table public.academic_terms, public.academic_courses, public.academic_goals to authenticated;
