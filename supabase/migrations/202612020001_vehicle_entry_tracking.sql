-- Vehicle entry tracking for the Security workspace. A vehicle entering the
-- premises is recorded with a purpose (sales/service/others) before any bill
-- or gate pass exists. Service-purpose entries are closed automatically when
-- that vehicle's gate pass is scanned and exit is confirmed, matched by
-- registration to the most recent still-open entry for that plate. Sales and
-- Others entries have no gate pass at all; security closes them directly.
--
-- Deliberately does NOT take gate_lock(): that global lock already serializes
-- every billing write system-wide (see its own comment in
-- 202611140002_gate_passes.sql about moving to per-vehicle locks under load),
-- and entry/exit logging must stay fast under continuous vehicle traffic at
-- the gate, independent of however busy the billing side is. Row-level
-- locking (`for update`) on the specific entry is enough here.
begin;

create table public.gate_entries (
 id uuid primary key,
 vehicle text not null check (vehicle ~ '^[A-Z0-9]+$' and length(vehicle) <= 15),
 purpose text not null check (purpose in ('sales','service','others')),
 entered_at timestamptz not null default clock_timestamp(),
 logged_by uuid references public.profiles(id) on delete set null,
 logged_by_name text not null,
 exited_at timestamptz,
 exited_by uuid references public.profiles(id) on delete set null,
 exited_by_name text,
 gate_pass_id uuid references public.gate_passes(id) on delete set null,
 check ((exited_at is null) = (exited_by_name is null)),
 check (gate_pass_id is null or purpose = 'service')
);
create index gate_entries_open_by_vehicle on public.gate_entries(vehicle) where exited_at is null;
create index gate_entries_open_by_purpose on public.gate_entries(purpose, entered_at) where exited_at is null;
alter table public.gate_entries enable row level security;
revoke all on public.gate_entries from public, anon, authenticated;
grant all on public.gate_entries to service_role;

create function public.app_log_vehicle_entry(staff uuid, vehicle text, purpose text) returns public.gate_entries
language plpgsql security definer set search_path = public as $$
declare v text; result gate_entries; begin
 perform app_set_actor(staff);
 if public.current_role() <> 'security' then raise exception 'Security role required' using errcode = '42501'; end if;
 v := gate_vehicle(vehicle);
 if v = '' or length(v) > 15 then raise exception 'Valid vehicle registration required' using errcode = '22023'; end if;
 if purpose not in ('sales','service','others') then raise exception 'Choose sales, service or others' using errcode = '22023'; end if;
 insert into gate_entries(id, vehicle, purpose, logged_by, logged_by_name)
  values (gen_random_uuid(), v, purpose, staff, (select full_name from profiles where id = staff))
  returning * into result;
 insert into audit_events(actor_id, action, detail)
  values (staff, 'vehicle_entered', jsonb_build_object('entry_id', result.id, 'vehicle', v, 'purpose', purpose));
 return result;
end $$;
revoke all on function public.app_log_vehicle_entry(uuid,text,text) from public, anon, authenticated;
grant execute on function public.app_log_vehicle_entry(uuid,text,text) to service_role;

-- Manual close for sales/others entries only; service entries can only close
-- through app_check_gate_pass below, since that is what confirms a real exit.
create function public.app_log_vehicle_exit(staff uuid, entry_id uuid) returns public.gate_entries
language plpgsql security definer set search_path = public as $$
declare result gate_entries; begin
 perform app_set_actor(staff);
 if public.current_role() <> 'security' then raise exception 'Security role required' using errcode = '42501'; end if;
 select * into result from gate_entries where id = entry_id for update;
 if result.id is null then raise exception 'Entry not found' using errcode = 'P0002'; end if;
 if result.exited_at is not null then raise exception 'This vehicle is already marked exited' using errcode = '55000'; end if;
 if result.purpose = 'service' then raise exception 'Service vehicles exit by scanning the gate pass' using errcode = '55000'; end if;
 update gate_entries set exited_at = clock_timestamp(), exited_by = staff,
  exited_by_name = (select full_name from profiles where id = staff)
  where id = entry_id returning * into result;
 insert into audit_events(actor_id, action, detail)
  values (staff, 'vehicle_exited', jsonb_build_object('entry_id', result.id, 'vehicle', result.vehicle, 'purpose', result.purpose));
 return result;
end $$;
revoke all on function public.app_log_vehicle_exit(uuid,uuid) from public, anon, authenticated;
grant execute on function public.app_log_vehicle_exit(uuid,uuid) to service_role;

create or replace function public.app_check_gate_pass(staff uuid, pass_hash text, confirm_exit boolean default false) returns jsonb
language plpgsql security definer set search_path=public as $$ declare p gate_passes; result jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role()<>'security' then raise exception 'Security role required' using errcode='42501'; end if;
 select * into p from gate_passes where code_hash=pass_hash for update;
 result:=gate_result(p);
 if confirm_exit and result->>'status'='Valid' then
 update gate_passes set status='used',exit_at=clock_timestamp(),guard_id=staff,
 guard_name=(select full_name from profiles where id=staff) where id=p.id returning * into p;
 insert into audit_events(actor_id,action,detail) values(staff,'gate_exit_confirmed',jsonb_build_object('pass_id',p.id,'vehicle',p.vehicle));
 -- Best-effort link: close the matching open Service entry for this plate,
 -- if one was logged. Harmless no-op if entry tracking was never used for it.
 update gate_entries set exited_at=clock_timestamp(),exited_by=staff,
  exited_by_name=(select full_name from profiles where id=staff),gate_pass_id=p.id
  where id=(select id from gate_entries where vehicle=p.vehicle and purpose='service' and exited_at is null order by entered_at desc limit 1);
 result:=gate_result(p) || jsonb_build_object('confirmed',true);
 end if;
 return result;
end $$;

notify pgrst, 'reload schema';
commit;
