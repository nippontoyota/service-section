begin;

-- Soft-cancellation: a Team Leader can cancel a submitted-but-not-yet-approved bill with
-- no payments on it, so the advisor can resubmit a corrected bill for the same invoice
-- number. The record, PDF and audit trail stay permanently (this app never hard-deletes
-- through the application layer) -- cancelling just excludes it from active work queues.
alter table public.bills add column cancelled_at timestamptz;
alter table public.bills add column cancelled_by uuid references public.profiles(id) on delete set null;
alter table public.bills add column cancellation_reason text;
alter table public.bills add constraint bills_cancellation_check check (
 (cancelled_at is null) = (cancelled_by is null) and (cancelled_at is null) = (cancellation_reason is null)
);

create or replace function public.app_cancel_bill(staff uuid, target uuid, reason text)
returns bills language plpgsql security definer set search_path = public as $$
declare b bills; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() <> 'team_leader' then raise exception 'Team Leader role required' using errcode = '42501'; end if;
 if nullif(trim(reason), '') is null then raise exception 'Say why this bill is being cancelled'; end if;
 select * into b from bills where id = target for update;
 if b.id is null or b.cancelled_at is not null or b.approval_status <> 'pending' or b.settlement_id is not null
 or not exists(select 1 from uploads where id = b.upload_id and confirmed_at is not null)
 or exists(select 1 from payments where bill_id = target)
 or (select branch_id from profiles where id = b.uploaded_by) is distinct from public.current_branch_id()
 then raise exception 'Only a submitted, not-yet-approved bill with no payments or approval request can be cancelled'; end if;
 update bills set cancelled_at = clock_timestamp(), cancelled_by = staff, cancellation_reason = trim(reason) where id = target returning * into b;
 insert into audit_events(actor_id, bill_id, action, detail) values(staff, target, 'bill_cancelled', jsonb_build_object('reason', b.cancellation_reason));
 return b;
end $$;

-- Exclude cancelled bills from the duplicate-invoice-reference check, so a cancelled
-- bill's invoice number can be freely resubmitted.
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
   where b2.upload_id<>target and u2.confirmed_at is not null and b2.cancelled_at is null
    and upper(trim(b2.invoice_reference))=upper(trim(tb.invoice_reference))
  )
 ) then
  raise exception 'An invoice with this number has already been submitted. Check this is not a duplicate scan before resubmitting.' using errcode = '23505';
 end if;
 return app_confirm_upload_before_duplicate_check(staff,target,tokens,contacts,require_token,declarations);
end $$;

notify pgrst, 'reload schema';
commit;
