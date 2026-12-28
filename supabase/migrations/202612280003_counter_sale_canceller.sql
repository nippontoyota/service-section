-- One counter sale person per branch may cancel that branch's counter sale bills, chosen by the
-- administrator. Kochuveli BP has no Team Leader, who cancels them everywhere else. For the same
-- reason a BP bill whose customer also has another department's bill stays with the BP Manager or
-- BP Team Leader where the branch has no approving Team Leader. Other branches are unchanged.
begin;

alter table public.profiles add column can_cancel_counter_sale boolean not null default false;
create unique index one_counter_sale_canceller on public.profiles (branch_id) where can_cancel_counter_sale;

-- The power goes with the role, the login and the branch.
create or replace function public.clear_accessories_canceller() returns trigger language plpgsql set search_path=public as $$ begin
 if new.role <> 'accessories' or not new.active or new.branch_id is null or new.branch_id is distinct from old.branch_id then new.can_cancel_accessories := false; end if;
 if new.role <> 'counter_sale' or not new.active or new.branch_id is null or new.branch_id is distinct from old.branch_id then new.can_cancel_counter_sale := false; end if;
 return new;
end $$;
drop trigger profile_accessories_canceller on public.profiles;
create trigger profile_accessories_canceller before update of role, active, branch_id on public.profiles
 for each row when (old.can_cancel_accessories or old.can_cancel_counter_sale) execute function public.clear_accessories_canceller();

create function public.app_set_counter_sale_canceller(actor uuid, target uuid, enabled boolean) returns void language plpgsql security definer set search_path=public as $$
declare p profiles; holder text; begin
 perform app_set_actor(actor);
 if public.current_role() is distinct from 'super_admin' then raise exception 'Super admin role required' using errcode = '42501'; end if;
 if enabled is null then raise exception 'Choose whether this person can cancel counter sale bills'; end if;
 select * into p from profiles where id = target for update;
 if p.id is null then raise exception 'Staff account not found'; end if;
 if enabled then
  if p.role <> 'counter_sale' or not p.active or p.branch_id is null then raise exception 'Choose an active counter sale account that belongs to a branch'; end if;
  select full_name into holder from profiles where branch_id = p.branch_id and can_cancel_counter_sale and id <> target;
  if holder is not null then raise exception '% already cancels counter sale bills for this branch. Turn that off first.', holder; end if;
 end if;
 update profiles set can_cancel_counter_sale = enabled where id = target;
 insert into audit_events(actor_id, action, detail) values(actor, 'counter_sale_canceller_changed', jsonb_build_object('target', target, 'enabled', enabled));
end $$;
revoke all on function public.app_set_counter_sale_canceller(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function public.app_set_counter_sale_canceller(uuid,uuid,boolean) to service_role;

-- Edits the three functions that decide this in place, and stops if any is not as expected.
do $mig$
declare
 item jsonb; pair jsonb; d text; found_n int;
 edits jsonb := jsonb_build_array(
  jsonb_build_object('f', 'bill_cancel_by(uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$when up.role in ('service_advisor','counter_sale') then 'team_leader'$a$, $b$when up.role = 'counter_sale' and exists(select 1 from profiles cs where cs.can_cancel_counter_sale and cs.active and cs.branch_id = up.branch_id) then 'counter_sale'
  when up.role in ('service_advisor','counter_sale') then 'team_leader'$b$, 1),
   jsonb_build_array($a$and not exists(
     select 1 from bills o join$a$, $b$and (not exists(select 1 from profiles tl where tl.role = 'team_leader' and tl.active and tl.can_approve and tl.branch_id = up.branch_id) or not exists(
     select 1 from bills o join$b$, 1),
   jsonb_build_array($a$gb.bill_id = o.id and gp.status = 'used'))$a$, $b$gb.bill_id = o.id and gp.status = 'used')))$b$, 1))),
  jsonb_build_object('f', 'require_bill_canceller(uuid,uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$(a.role = 'accessories' and a.can_cancel_accessories))$a$, $b$(a.role = 'accessories' and a.can_cancel_accessories) or (a.role = 'counter_sale' and a.can_cancel_counter_sale))$b$, 1),
   jsonb_build_array($a$when 'accessories' then 'Only the accessories person$a$, $b$when 'counter_sale' then 'Only the counter sale person assigned to cancel bills in this branch can cancel this one'
   when 'accessories' then 'Only the accessories person$b$, 1))),
  jsonb_build_object('f', 'desk_snapshot()', 'p', jsonb_build_array(
   jsonb_build_array($a$ or (public.current_role()='bp_team_leader' and up.role='service_advisor_bp'$a$, $b$ or (public.current_role()='counter_sale' and up.role='counter_sale' and u.confirmed_at is not null and up.branch_id is not distinct from public.current_branch_id()
     and exists(select 1 from profiles me where me.id=app_actor_id() and me.can_cancel_counter_sale))
 or (public.current_role()='bp_team_leader' and up.role='service_advisor_bp'$b$, 1),
   jsonb_build_array($a$in ('team_leader','bp_team_leader','accessories') then bill_cancel_by$a$, $b$in ('team_leader','bp_team_leader','accessories','counter_sale') then bill_cancel_by$b$, 1))));
begin
 for item in select value from jsonb_array_elements(edits) loop
  d := replace(pg_get_functiondef(('public.' || (item->>'f'))::regprocedure), chr(13)||chr(10), chr(10));
  for pair in select value from jsonb_array_elements(item->'p') loop
   found_n := (length(d) - length(replace(d, pair->>0, ''))) / length(pair->>0);
   if found_n <> (pair->>2)::int then raise exception '%: % matches for %', item->>'f', found_n, pair->>0; end if;
   d := replace(d, pair->>0, pair->>1);
  end loop;
  execute d;
 end loop;
end $mig$;

notify pgrst, 'reload schema';
commit;
