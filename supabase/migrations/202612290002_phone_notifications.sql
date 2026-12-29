-- Phone notifications for the people who approve requests and cancel bills. One row per phone (or
-- browser) that turned them on. Reached only through the service role, like every other table here.
begin;

create table public.push_subscriptions (
 endpoint text primary key check (endpoint ~ '^https://' and length(endpoint) <= 1000),
 p256dh text not null check (length(p256dh) <= 200),
 auth text not null check (length(auth) <= 100),
 staff_id uuid not null references public.profiles(id) on delete cascade,
 -- The sign-in it was last used with, so signing out on that phone stops it.
 session_hash text not null,
 created_at timestamptz not null default now()
);
create index push_subscriptions_staff on public.push_subscriptions(staff_id);
create index push_subscriptions_session on public.push_subscriptions(session_hash);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from public, anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions to service_role;

-- Who approves or cancels anything at all. The same rule as app_approval_action and require_bill_canceller.
create function public.push_eligible(p profiles) returns boolean
language sql immutable set search_path = public as $$
 select p.active and ((p.role = 'team_leader' and p.can_approve) or p.role = 'bp_team_leader')
$$;

-- Saves this phone for the person signed in on it. A phone belongs to whoever used it last, so someone
-- who gets no notifications signing in on a leader's phone takes it off the leader.
create function public.app_save_push(staff uuid, session_hash text, endpoint text, p256dh text, auth text) returns boolean
language plpgsql security definer set search_path = public as $$
#variable_conflict use_variable
declare who profiles; begin
 select * into who from profiles where id = staff;
 if who.id is null or not push_eligible(who) then
  delete from push_subscriptions s where s.endpoint = app_save_push.endpoint;
  return false;
 end if;
 insert into push_subscriptions as s (endpoint, p256dh, auth, staff_id, session_hash)
 values (app_save_push.endpoint, app_save_push.p256dh, app_save_push.auth, staff, app_save_push.session_hash)
 on conflict on constraint push_subscriptions_pkey do update
  set p256dh = excluded.p256dh, auth = excluded.auth, staff_id = excluded.staff_id, session_hash = excluded.session_hash;
 -- Old phones and reinstalled browsers would otherwise pile up.
 delete from push_subscriptions s where s.staff_id = staff and s.endpoint not in
  (select k.endpoint from push_subscriptions k where k.staff_id = staff order by (k.endpoint = app_save_push.endpoint) desc, k.created_at desc limit 5);
 return true;
end $$;

-- A new password usually means the old phone or password is no longer trusted. A phone still signed in
-- registers itself again the next time BillDesk opens on it.
create function public.forget_push_subscriptions() returns trigger
language plpgsql security definer set search_path = public as $$
begin
 if tg_table_name = 'staff_credentials' then
  if new.password_hash is distinct from old.password_hash then delete from push_subscriptions where staff_id = new.staff_id; end if;
 elsif not new.active then delete from push_subscriptions where staff_id = new.id;
 end if;
 return null;
end $$;
create trigger forget_push_on_password after update on public.staff_credentials for each row execute function forget_push_subscriptions();
create trigger forget_push_on_disable after update of active on public.profiles for each row execute function forget_push_subscriptions();

-- The phones to tell about a request that is waiting, and what to say. Null when nothing is waiting.
create function public.app_push_request(target uuid) returns jsonb
language sql stable security definer set search_path = public as $$
 with request as (
  select s.id, s.kind, s.recorded_by, by.branch_id, by.bills_for, by.full_name,
   (select sum(coalesce((e->>'creditPaise')::bigint, (e->>'insurerPaise')::bigint)) from jsonb_array_elements(s.proposal) e) amount,
   (select b.id from bills b where b.settlement_id = s.id order by b.id limit 1) bill_id,
   not exists(select 1 from bills b join profiles up on up.id = b.uploaded_by where b.settlement_id = s.id and up.role <> 'service_advisor_bp') only_bp
  from settlement_cases s join profiles by on by.id = s.recorded_by
  where s.id = target and s.state = 'pending' and not s.revoked)
 select jsonb_build_object('kind', r.kind, 'amount_paise', r.amount, 'by', r.full_name, 'bill_id', r.bill_id,
  'phones', coalesce((select jsonb_agg(jsonb_build_object('endpoint', k.endpoint, 'p256dh', k.p256dh, 'auth', k.auth))
   from push_subscriptions k join profiles p on p.id = k.staff_id
   where push_eligible(p) and p.branch_id is not distinct from r.branch_id
    and (p.role = 'team_leader' or (p.manager and r.only_bp))
    -- Someone who also makes bills is not told about their own request.
    and p.id is distinct from r.bills_for), '[]'))
 from request r where r.bill_id is not null
$$;

-- The same for each earlier bill that a new upload says it replaces.
create function public.app_push_cancellations(target_upload uuid) returns jsonb
language sql stable security definer set search_path = public as $$
 select coalesce(jsonb_agg(jsonb_build_object('reference', old.invoice_reference, 'by', by.full_name, 'bill_id', old.id,
  'phones', coalesce((select jsonb_agg(jsonb_build_object('endpoint', k.endpoint, 'p256dh', k.p256dh, 'auth', k.auth))
   from push_subscriptions k join profiles p on p.id = k.staff_id
   where push_eligible(p) and p.role = bill_cancel_by(old.id) and p.branch_id is not distinct from owner.branch_id
    and p.id is distinct from by.bills_for), '[]'))), '[]')
 from bills b join uploads u on u.id = b.upload_id join profiles by on by.id = b.uploaded_by
  join bills old on old.id = b.replaces_bill_id join profiles owner on owner.id = old.uploaded_by
 where b.upload_id = target_upload and u.confirmed_at is not null and b.cancelled_at is null and old.cancelled_at is null
$$;

revoke all on function push_eligible(profiles), app_save_push(uuid,text,text,text,text), forget_push_subscriptions(), app_push_request(uuid), app_push_cancellations(uuid) from public, anon, authenticated;
grant execute on function app_save_push(uuid,text,text,text,text), app_push_request(uuid), app_push_cancellations(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
