-- Grant the browser only the operations used by the live group room.
-- Row-level security remains responsible for checking group membership.
revoke all on table public.messages, public.message_reactions from anon;
grant select, insert on table public.messages to authenticated;
grant select, insert, delete on table public.message_reactions to authenticated;

-- The room shows a sender's display name through this foreign-key relation.
-- Keep the grant column-scoped; profile RLS still controls which rows are visible.
grant select (id, display_name) on table public.profiles to authenticated;
