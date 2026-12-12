begin;

-- A re-scan/re-export of the same physical invoice produces a different file
-- hash (so the upload-time file_hash dedup check in app/api/uploads/[id]/process
-- misses it), and the invoice_reference uniqueness index only applies once a
-- bill is approved -- so two pending submissions of the same invoice number
-- could slip through both guards (seen in production for TXK26-11742).
-- This is the inner function that app_confirm_upload (renamed here, with a
-- thin duplicate-check wrapper created under the original name) delegates to.
alter function public.app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean,jsonb)
  rename to app_confirm_upload_before_duplicate_check;

create or replace function public.app_confirm_upload(staff uuid, target uuid, tokens jsonb default '{}', contacts jsonb default '{}', require_token boolean default false, declarations jsonb default '{}')
returns uploads language plpgsql security definer set search_path = public as $$
declare existing uploads; begin
 select * into existing from uploads where id=target and uploaded_by=staff;
 if existing.id is not null and existing.status='confirmed' and existing.confirmed_at is not null then return existing; end if;
 if exists (
  select 1 from bills tb
  where tb.upload_id=target and nullif(trim(tb.invoice_reference),'') is not null
  and exists (
   select 1 from bills b2 join uploads u2 on u2.id=b2.upload_id
   where b2.upload_id<>target and u2.confirmed_at is not null
    and upper(trim(b2.invoice_reference))=upper(trim(tb.invoice_reference))
  )
 ) then
  raise exception 'An invoice with this number has already been submitted. Check this is not a duplicate scan before resubmitting.' using errcode = '23505';
 end if;
 return app_confirm_upload_before_duplicate_check(staff,target,tokens,contacts,require_token,declarations);
end $$;

notify pgrst, 'reload schema';
commit;
