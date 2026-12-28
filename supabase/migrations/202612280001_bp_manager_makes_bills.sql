-- A BP Manager who also bills works both jobs from one login. The bills belong to a second, hidden
-- Service advisor BP profile, so every existing rule about uploaders and approvers stays as it is.
-- Nothing changes for anyone until an administrator ticks the option for a BP Manager.
begin;

alter table public.profiles add column makes_bills boolean not null default false;
-- Set only on the hidden profile: the account it belongs to. It never has a password of its own.
alter table public.profiles add column bills_for uuid unique references public.profiles(id) on delete cascade;
alter table public.profiles add constraint profiles_bills_for_role check (bills_for is null or role = 'service_advisor_bp');
-- The session always belongs to the real account; this only says which side is on screen.
alter table public.staff_sessions add column as_biller boolean not null default false;

-- The hidden profile follows its account: disabled, moved to another role or unticked, it stops working.
create function public.sync_bills_profile() returns trigger
language plpgsql security definer set search_path = public as $$ begin
 update profiles set full_name = new.full_name, branch_id = new.branch_id,
  active = new.active and new.makes_bills and new.manager and new.role = 'bp_team_leader'
  where bills_for = new.id;
 return new;
end $$;
create trigger profile_bills_side after update of active, role, manager, makes_bills, full_name, branch_id on public.profiles
for each row when (new.bills_for is null) execute function public.sync_bills_profile();

create function public.refuse_bills_password() returns trigger
language plpgsql security definer set search_path = public as $$ begin
 if exists(select 1 from profiles where id = new.staff_id and bills_for is not null)
 then raise exception 'This profile has no password. Use the BP Manager account it belongs to'; end if;
 return new;
end $$;
create trigger credential_not_for_bills_side before insert or update on public.staff_credentials
for each row execute function public.refuse_bills_password();

create function public.app_set_makes_bills(actor uuid, target uuid, enabled boolean) returns void
language plpgsql security definer set search_path = public as $$
declare p profiles; begin
 perform app_set_actor(actor);
 if public.current_role() is distinct from 'super_admin' then raise exception 'Super admin role required' using errcode = '42501'; end if;
 if enabled is null then raise exception 'Choose whether this person also makes BP bills'; end if;
 select * into p from profiles where id = target for update;
 if p.id is null then raise exception 'Staff account not found'; end if;
 if enabled then
  if p.role <> 'bp_team_leader' or not p.manager or not p.active or p.branch_id is null then raise exception 'Choose an active BP Manager account that belongs to a branch'; end if;
  if not exists(select 1 from profiles where bills_for = p.id) then
   if exists(select 1 from profiles where staff_id = left(p.staff_id, 33) || '_bills') then raise exception 'The user ID % is already in use, so this option cannot be turned on', left(p.staff_id, 33) || '_bills'; end if;
   insert into profiles(staff_id, full_name, role, active, must_change_password, branch_id, bills_for)
    values(left(p.staff_id, 33) || '_bills', p.full_name, 'service_advisor_bp', false, false, p.branch_id, p.id);
  end if;
 end if;
 update profiles set makes_bills = enabled where id = p.id;
 insert into audit_events(actor_id, action, detail) values(actor, 'makes_bills_changed', jsonb_build_object('target', target, 'enabled', enabled));
end $$;

revoke all on function public.sync_bills_profile() from public, anon, authenticated;
revoke all on function public.refuse_bills_password() from public, anon, authenticated;
revoke all on function public.app_set_makes_bills(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.app_set_makes_bills(uuid, uuid, boolean) to service_role;

notify pgrst, 'reload schema';
commit;
