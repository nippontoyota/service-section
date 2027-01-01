-- A General Manager approves credit and insurance like a Team Leader, and is the only person in the branch
-- who can cancel bills. Branches without one keep the department rules. They do not record payments.
begin;

alter table public.profiles add column general_manager boolean not null default false,
 add constraint profiles_general_manager check (not general_manager or (role = 'team_leader' and can_approve and not manager and branch_id is not null));
-- One per branch, beside the branch's Team Leader and managers.
create unique index one_active_general_manager on public.profiles (branch_id) where general_manager and active;
drop index public.one_active_team_leader;
create unique index one_active_team_leader on public.profiles (role, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
 where role = 'team_leader' and active and can_approve and not manager and not general_manager;

-- Edits the existing functions in place, and stops if any is not as expected.
do $mig$
declare
 item jsonb; pair jsonb; d text; found_n int;
 edits jsonb := jsonb_build_array(
  jsonb_build_object('f', 'bill_cancel_by(uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$ select case
$a$, $b$ select case
  when exists(select 1 from profiles gm where gm.general_manager and gm.active and gm.branch_id = up.branch_id) then 'general_manager'
$b$))),
  jsonb_build_object('f', 'require_bill_canceller(uuid,uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$if owner_role is distinct from a.role then$a$, $b$if owner_role is distinct from (case when a.general_manager then 'general_manager' else a.role end) then$b$),
   jsonb_build_array($a$exception '%', case owner_role
$a$, $b$exception '%', case owner_role
   when 'general_manager' then 'Only the General Manager can cancel bills in this branch'
$b$))),
  jsonb_build_object('f', 'app_push_cancellations(uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$p.role = bill_cancel_by(old.id)$a$, $b$(case when p.general_manager then 'general_manager' else p.role end) = bill_cancel_by(old.id)$b$))),
  jsonb_build_object('f', 'desk_visible_bills()', 'p', jsonb_build_array(
   jsonb_build_array($a$and (up.role = 'service_advisor' or b.settlement_id is not null
$a$, $b$and (up.role = 'service_advisor' or b.settlement_id is not null or (me.general_manager and u.confirmed_at is not null)
$b$))),
  jsonb_build_object('f', 'app_approval_action(uuid,uuid,jsonb)', 'p', jsonb_build_array(
   jsonb_build_array($a$when actor.manager then 'Service Manager'$a$, $b$when actor.general_manager then 'General Manager' when actor.manager then 'Service Manager'$b$))),
  jsonb_build_object('f', 'app_settle_bills(uuid,uuid,jsonb)', 'p', jsonb_build_array(
   jsonb_build_array($a$  if actor.role in ('team_leader','bp_team_leader') then
$a$, $b$  if actor.general_manager then raise exception 'The General Manager does not record payments'; end if;
  if actor.role in ('team_leader','bp_team_leader') then
$b$))),
  jsonb_build_object('f', 'app_head_people(uuid,uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$'manager', p.manager,$a$, $b$'manager', p.manager, 'general_manager', p.general_manager,$b$))),
  jsonb_build_object('f', 'app_staff_account(uuid,text,uuid,text,text,text,text,boolean,uuid)', 'p', jsonb_build_array(
   jsonb_build_array($a$is_manager boolean := coalesce(role_name in ('service_manager','bp_manager'), false);$a$, $b$is_manager boolean := coalesce(role_name in ('service_manager','bp_manager'), false); is_general boolean := coalesce(role_name = 'general_manager', false);$b$),
   jsonb_build_array($a$case role_name when 'service_manager' then 'team_leader'$a$, $b$case role_name when 'general_manager' then 'team_leader' when 'service_manager' then 'team_leader'$b$),
   jsonb_build_array($a$must_change_password,branch_id,manager)$a$, $b$must_change_password,branch_id,manager,general_manager)$b$),
   jsonb_build_array($a$false,branch_id,is_manager)$a$, $b$false,branch_id,is_manager,is_general)$b$),
   jsonb_build_array($a$manager=is_manager, can_approve=can_approve or is_manager where$a$, $b$manager=is_manager, general_manager=is_general, can_approve=can_approve or is_manager or is_general where$b$),
   jsonb_build_array($a$ if broken = 'one_active_manager' then$a$, $b$ if broken = 'one_active_general_manager' then raise exception 'This branch already has an active General Manager. Disable that one first.' using errcode = '23505'; end if;
 if broken = 'one_active_manager' then$b$))));
begin
 for item in select value from jsonb_array_elements(edits) loop
  d := pg_get_functiondef(('public.' || (item->>'f'))::regprocedure);
  for pair in select value from jsonb_array_elements(item->'p') loop
   found_n := (length(d) - length(replace(d, pair->>0, ''))) / length(pair->>0);
   if found_n <> 1 then raise exception '%: % matches for %', item->>'f', found_n, pair->>0; end if;
   d := replace(d, pair->>0, pair->>1);
  end loop;
  execute d;
 end loop;
end $mig$;

notify pgrst, 'reload schema';
commit;
