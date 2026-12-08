-- Private textbook PDFs: each signed-in user can only read, upload, or remove
-- files inside their own UUID folder. Files are never publicly addressable.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('colosseum-textbooks', 'colosseum-textbooks', false, 52428800, array['application/pdf'])
on conflict (id) do update set
  name = excluded.name,
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "students read own textbooks" on storage.objects;
create policy "students read own textbooks"
on storage.objects for select to authenticated
using (
  bucket_id = 'colosseum-textbooks'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "students upload own textbooks" on storage.objects;
create policy "students upload own textbooks"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'colosseum-textbooks'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "students delete own textbooks" on storage.objects;
create policy "students delete own textbooks"
on storage.objects for delete to authenticated
using (
  bucket_id = 'colosseum-textbooks'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
