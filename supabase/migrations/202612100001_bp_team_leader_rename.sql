-- Rename bp_manager -> bp_team_leader (clearer name; a live account already
-- exists for MV01A, so the role value itself must be migrated, not just the
-- allowed-values constraint). Also narrow team_leader's general branch
-- visibility to service_advisor uploads only -- credit/insurance approval
-- requests from every uploader role (accessories, counter_sale,
-- service_advisor_bp included) must keep reaching the regular Team Leader's
-- Approvals & follow-up queue, which independently filters for a settlement,
-- so any bill carrying one stays visible to team_leader regardless of who
-- uploaded it.
begin;

alter table public.profiles drop constraint profiles_role_check;
update public.profiles set role = 'bp_team_leader' where role = 'bp_manager';
alter table public.profiles add constraint profiles_role_check
 check(role in ('cashier','service_advisor','super_admin','security','team_leader','accessories','counter_sale','accounts_head','service_advisor_bp','bp_team_leader'));

create or replace function public.app_staff_account(actor uuid, operation text, target uuid default null,
 new_hash text default null, login_id text default null, name text default null,
 role_name text default null, enabled boolean default null, branch_id uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare a profiles; result uuid := target; existing profiles; begin
 select * into a from profiles where id=actor and active for update;
 if not found then raise exception 'Active staff login required'; end if;
 if operation = 'password' then
  result := actor;
 else
  if a.role <> 'super_admin' or a.must_change_password then raise exception 'Super admin role required'; end if;
  if target = actor then raise exception 'You cannot disable or reset your own account here'; end if;
 end if;
 if operation = 'create_staff' then
  if nullif(trim(name),'') is null or length(name)>100 then raise exception 'Valid staff name required'; end if;
  if role_name in ('super_admin','accounts_head') and branch_id is null then
   -- fine: super_admin is always global; a global accounts_head is branch_id null by design
   null;
  elsif role_name not in ('super_admin') and branch_id is null then
   raise exception 'A branch is required for this role';
  end if;
  if branch_id is not null and not exists(select 1 from branches where id=branch_id) then raise exception 'Branch not found'; end if;
  insert into profiles(staff_id,full_name,role,must_change_password,branch_id)
  values(login_id,trim(name),role_name,false,branch_id) returning id into result;
 elsif operation not in ('password','reset_staff','toggle_staff','change_role') then
  raise exception 'Unknown staff operation';
 else
  select * into existing from profiles where id=result for update;
  if not found then raise exception 'Staff account not found'; end if;
 end if;
 if operation = 'toggle_staff' then
  if enabled is null then raise exception 'Account status required'; end if;
  update profiles set active=enabled where id=result;
 elsif operation = 'change_role' then
  if role_name is null or role_name not in ('cashier','service_advisor','service_advisor_bp','super_admin','security','team_leader','accessories','counter_sale','accounts_head','bp_team_leader') then
   raise exception 'Valid role required';
  end if;
  if role_name not in ('super_admin','accounts_head') and existing.branch_id is null then raise exception 'A branch is required for this role'; end if;
  update profiles set role=role_name where id=result;
 else
  insert into staff_credentials(staff_id,password_hash) values(result,new_hash)
  on conflict(staff_id) do update set password_hash=excluded.password_hash;
  update profiles set must_change_password=(operation = 'reset_staff') where id=result;
 end if;
 insert into audit_events(actor_id,action,detail)
 values(actor,operation,jsonb_build_object('target',result,'active',enabled,'role',role_name));
 return result;
end $$;
revoke all on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean,uuid) from public, anon, authenticated;
grant execute on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean,uuid) to service_role;

create or replace function public.desk_snapshot() returns jsonb language sql stable security definer set search_path=public as $$
 with visible as (
 select b.* from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
  join profiles up on up.id=b.uploaded_by
 where public.current_role()='super_admin'
 or (public.current_role()='accounts_head' and public.current_branch_id() is null)
 or (public.current_role() in ('service_advisor','accessories','counter_sale','service_advisor_bp')
     and (b.uploaded_by=app_actor_id()
          or b.customer_id in (select bb.customer_id from bills bb where bb.uploaded_by=app_actor_id() and bb.customer_id is not null)))
 or (public.current_role()='cashier' and u.confirmed_at is not null and case_approved(b.settlement_id) and up.branch_id is not distinct from public.current_branch_id())
 or (public.current_role()='accounts_head' and public.current_branch_id() is not null and u.confirmed_at is not null and up.branch_id is not distinct from public.current_branch_id())
 or (public.current_role()='team_leader' and up.branch_id is not distinct from public.current_branch_id()
     and (up.role='service_advisor' or b.settlement_id is not null))
 or (public.current_role()='bp_team_leader' and up.role='service_advisor_bp' and up.branch_id is not distinct from public.current_branch_id())
 ) select jsonb_build_object('as_of',now(),
 'bills',coalesce((select jsonb_agg(to_jsonb(b)||jsonb_build_object('settlement',(select to_jsonb(s) from settlement_cases s where s.id=b.settlement_id),
 'group',(select to_jsonb(g) from bill_groups g where g.id=b.group_id),
 'gate_completed',exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used'),
 'uploads',jsonb_build_object('original_filename',u.original_filename,'confirmed_at',u.confirmed_at,'file_hash',u.file_hash)) order by b.created_at desc) from visible b join uploads u on u.id=b.upload_id),'[]'),
 'payments',coalesce((select jsonb_agg(p order by p.occurred_at desc) from payments p where bill_id in(select id from visible)),'[]'),
 'audit',coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where public.current_role()='super_admin' or bill_id in(select id from visible)),'[]'),
 'staff',coalesce((select jsonb_agg(p) from profiles p where public.current_role()='super_admin'
  or (public.current_role()='accounts_head' and public.current_branch_id() is null)
  or (public.current_role() in ('cashier','team_leader','accounts_head') and p.branch_id is not distinct from public.current_branch_id())
  or (public.current_role() in ('service_advisor','accessories','counter_sale','service_advisor_bp') and (p.id=app_actor_id() or (p.role in ('service_advisor','accessories','counter_sale','service_advisor_bp','team_leader') and p.branch_id is not distinct from public.current_branch_id())))
  or (public.current_role()='bp_team_leader' and p.role='service_advisor_bp' and p.branch_id is not distinct from public.current_branch_id())),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$$;

notify pgrst, 'reload schema';
commit;
