-- Three fixes found while investigating a draft-bill deletion failure:
-- 1. (App-layer, no migration needed) audit_events left behind by pre-submission
--    actions (set_bill_route, save_request) blocked deleting the draft bill via
--    ON DELETE RESTRICT; the delete route now clears them first.
-- 2. (App-layer, no migration needed) deleting a draft bill that already carried
--    a credit/insurance request orphaned or desynced that settlement_cases row.
-- 3. Below: desk_snapshot()'s Team Leader visibility clause excluded bills with
--    no settlement at all, because `s.state<>'draft'` is NULL (not true) when
--    the left-joined settlement_cases row is absent. Currently harmless, since
--    the Team Leader workspace only looks at bills with a settlement anyway,
--    but it should not rely on that coincidence.
-- 4. Below: creating or reactivating a second active Team Leader raised a raw
--    unique-constraint error instead of the same clear message demo mode gives.
begin;

create or replace function public.desk_snapshot() returns jsonb language sql stable security definer set search_path=public as $$
 with visible as (
 select b.* from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
 where public.current_role()='super_admin' or (public.current_role()='service_advisor' and b.uploaded_by=app_actor_id())
 or (public.current_role()='cashier' and u.confirmed_at is not null and case_approved(b.settlement_id))
 or (public.current_role()='team_leader' and u.confirmed_at is not null and (s.state is null or s.state<>'draft'))
 ) select jsonb_build_object('as_of',now(),
 'bills',coalesce((select jsonb_agg(to_jsonb(b)||jsonb_build_object('settlement',(select to_jsonb(s) from settlement_cases s where s.id=b.settlement_id),
 'gate_completed',exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used'),
 'uploads',jsonb_build_object('original_filename',u.original_filename,'confirmed_at',u.confirmed_at,'file_hash',u.file_hash)) order by b.created_at desc) from visible b join uploads u on u.id=b.upload_id),'[]'),
 'payments',coalesce((select jsonb_agg(p order by p.occurred_at desc) from payments p where bill_id in(select id from visible)),'[]'),
 'audit',coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where public.current_role()='super_admin' or bill_id in(select id from visible)),'[]'),
 'staff',coalesce((select jsonb_agg(p) from profiles p where public.current_role() in ('super_admin','cashier','team_leader') or (public.current_role()='service_advisor' and (p.id=app_actor_id() or p.role in ('service_advisor','team_leader')))),'[]'))
$$;

create or replace function public.app_staff_account(actor uuid, operation text, target uuid default null,
 new_hash text default null, login_id text default null, name text default null,
 role_name text default null, enabled boolean default null) returns uuid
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
  if role_name = 'team_leader' and exists(select 1 from profiles where role='team_leader' and active) then
   raise exception 'This branch already has an active Team Leader';
  end if;
  insert into profiles(staff_id,full_name,role,must_change_password)
  values(login_id,trim(name),role_name,false) returning id into result;
 elsif operation not in ('password','reset_staff','toggle_staff') then
  raise exception 'Unknown staff operation';
 else
  select * into existing from profiles where id=result for update;
  if not found then raise exception 'Staff account not found'; end if;
 end if;
 if operation = 'toggle_staff' then
  if enabled is null then raise exception 'Account status required'; end if;
  if enabled and existing.role='team_leader' and exists(select 1 from profiles where role='team_leader' and active and id<>result) then
   raise exception 'This branch already has an active Team Leader';
  end if;
  update profiles set active=enabled where id=result;
 else
  insert into staff_credentials(staff_id,password_hash) values(result,new_hash)
  on conflict(staff_id) do update set password_hash=excluded.password_hash;
  update profiles set must_change_password=(operation = 'reset_staff') where id=result;
 end if;
 insert into audit_events(actor_id,action,detail)
 values(actor,operation,jsonb_build_object('target',result,'active',enabled));
 return result;
end $$;

revoke all on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean) from public, anon, authenticated;
grant execute on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean) to service_role;
notify pgrst, 'reload schema';
commit;
