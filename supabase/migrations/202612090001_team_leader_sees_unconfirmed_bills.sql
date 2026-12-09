-- Team Leader's branch-wide "All bills" view should include every bill in
-- their branch, including unconfirmed drafts (e.g. accessories staff who
-- haven't submitted yet), so they can see and follow up on in-progress work
-- across every uploader role (service advisor, accessories, counter sale,
-- service advisor BP). Drop the confirmed-only gate for team_leader; every
-- other role's visibility rule is unchanged.
begin;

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
 or (public.current_role()='team_leader' and up.branch_id is not distinct from public.current_branch_id())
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
  or (public.current_role() in ('service_advisor','accessories','counter_sale','service_advisor_bp') and (p.id=app_actor_id() or (p.role in ('service_advisor','accessories','counter_sale','service_advisor_bp','team_leader') and p.branch_id is not distinct from public.current_branch_id())))),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$$;

notify pgrst, 'reload schema';
commit;
