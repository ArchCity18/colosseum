-- Drop provably dead tables from the original 0001 schema.
--
-- Evidence (checked 2026-12-26 against the whole src/ tree and every
-- migration 0002-0022): the app reads/writes exactly these public
-- tables -- profiles, study_groups, group_members, messages,
-- message_reactions, academic_terms, academic_courses,
-- platform_admins, workspace_sections -- plus group_invites,
-- ai_request_windows and ai_credit_reservations through RPCs, and
-- storage.objects for files. Decks, quizzes, tasks, courses,
-- resources and academic settings live in the synced local workspace
-- (workspace_sections payloads), NOT in the like-named 0001 tables;
-- the words "courses"/"resources"/"quizzes" in src/ are workspace
-- section names, never .from("courses") table queries. No RPC body
-- in any later migration references the tables below either
-- (admin_dashboard_stats counts storage.objects, not resources;
-- save_academic_records writes only academic_terms/courses).
--
-- Kept, deliberately:
--   * profiles, study_groups, group_members, group_invites,
--     messages, message_reactions -- live group/chat feature.
--   * academic_terms, academic_courses -- live academic records.
--   * academic_institutions -- unused by src/, but profiles and
--     academic_terms carry FKs to it; dropping it means altering
--     live tables, so it stays until that is its own reviewed change.
--   * platform_admins, ai_request_windows, ai_credit_reservations,
--     workspace_sections -- live.
--   * group_role / record_status types and the vector extension --
--     still referenced by kept tables / harmless to keep.
--
-- Safety: this migration REFUSES to run if any candidate table
-- contains a row. "Dead in code" is not proof of "empty in
-- production" (manual inserts, an old build, a lecturer demo), and
-- dropping data is the one irreversible step here. If it raises,
-- inspect/export those rows first, then re-run; nothing is dropped
-- by a refused run. No CASCADE: tables are dropped children-first
-- in FK order, so an unexpected dependent object fails the drop
-- loudly instead of being silently removed with it. Policies,
-- grants and indexes on the dropped tables go with them, which also
-- removes their 0019 restrictive MFA policies -- correct, the
-- tables no longer exist.
--
-- Rollback: re-running 0001 recreates the empty schema (minus later
-- grant/policy tweaks in 0008/0014 on questions). There is no data
-- rollback, which is why the non-empty guard exists.

do $$
declare
  candidate text;
  row_count bigint;
  offenders text := '';
begin
  foreach candidate in array array[
    'quiz_answers', 'quiz_attempts', 'questions', 'quizzes',
    'flashcard_reviews', 'flashcards', 'flashcard_decks',
    'document_chunks', 'documents',
    'study_sessions', 'study_tasks',
    'academic_recommendations', 'academic_analyses', 'academic_goals',
    'ai_usage_records', 'resources', 'courses'
  ]
  loop
    if to_regclass('public.' || candidate) is not null then
      execute pg_catalog.format('select count(*) from public.%I', candidate)
        into row_count;
      if row_count > 0 then
        offenders := offenders
          || pg_catalog.format('%s (%s rows) ', candidate, row_count);
      end if;
    end if;
  end loop;
  if offenders <> '' then
    raise exception
      'Refusing to drop dead tables that still contain data: %. Export or clear them first, then re-run 0023.',
      offenders;
  end if;
end;
$$;

-- Children before parents (FK order), no CASCADE.
drop table if exists public.quiz_answers;
drop table if exists public.quiz_attempts;
drop table if exists public.questions;
drop table if exists public.quizzes;
drop table if exists public.flashcard_reviews;
drop table if exists public.flashcards;
drop table if exists public.flashcard_decks;
drop table if exists public.document_chunks;
drop table if exists public.documents;
drop table if exists public.study_sessions;
drop table if exists public.academic_recommendations;
drop table if exists public.study_tasks;
drop table if exists public.academic_analyses;
drop table if exists public.academic_goals;
drop table if exists public.ai_usage_records;
drop table if exists public.resources;
drop table if exists public.courses;
