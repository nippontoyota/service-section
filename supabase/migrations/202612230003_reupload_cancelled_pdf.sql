-- Apply before deploying the matching app version: the upload check reads released_at.
begin;

-- Set once every bill in a submitted PDF is cancelled. The same PDF may then be submitted
-- again, for example on credit instead of cash. A PDF with any live bill stays blocked.
alter table public.uploads add column released_at timestamptz;

create function public.release_cancelled_upload() returns trigger
language plpgsql security definer set search_path = public as $$
begin
 update uploads u set released_at = case when exists(select 1 from bills b where b.upload_id = u.id and b.cancelled_at is null) then null else clock_timestamp() end
 where u.id = new.upload_id;
 return null;
end $$;
revoke all on function public.release_cancelled_upload() from public, anon, authenticated;

create trigger bills_release_cancelled_upload after update of cancelled_at on public.bills
for each row when (old.cancelled_at is distinct from new.cancelled_at) execute function public.release_cancelled_upload();

update public.uploads u set released_at = clock_timestamp()
where u.confirmed_at is not null and exists(select 1 from public.bills b where b.upload_id = u.id)
 and not exists(select 1 from public.bills b where b.upload_id = u.id and b.cancelled_at is null);

drop index public.uploads_confirmed_hash_unique;
create unique index uploads_confirmed_hash_unique on public.uploads(file_hash)
where confirmed_at is not null and file_hash is not null and released_at is null;

notify pgrst, 'reload schema';
commit;
