-- Stage D smoke: run after 0032 in a transaction; asserts shape/grants only
-- (no real user deletion). Recent-auth with no JWT must fail closed.
begin;
do $$
begin
  if public.recent_auth_satisfied() then raise exception 'recent auth must fail closed without JWT'; end if;
  if has_function_privilege('authenticated','public.delete_own_account()','execute') then
    raise exception 'old deletion RPC still directly executable'; end if;
  if not has_function_privilege('authenticated','public.delete_own_account_confirmed(text)','execute') then
    raise exception 'confirmed deletion RPC not executable'; end if;
end $$;
rollback;
