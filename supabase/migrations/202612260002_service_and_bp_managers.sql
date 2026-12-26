-- A Service Manager approves and cancels like the Team Leader; a BP Manager does both for BP.
-- Existing accounts keep their powers: manager is false for all of them.
begin;

alter table public.profiles add column manager boolean not null default false;
alter table public.profiles add constraint profiles_manager_role check (not manager or role in ('team_leader','bp_team_leader'));
-- Title of whoever approved, for the printed form. Null on approvals before this: all by a Team Leader.
alter table public.settlement_cases add column approved_title text;

-- Still one approving Team Leader per branch, plus at most one manager of each kind.
drop index public.one_active_team_leader;
create unique index one_active_team_leader on public.profiles (role, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
 where (role = 'team_leader' and active and can_approve and not manager);
create unique index one_active_manager on public.profiles (role, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
 where (manager and active);

CREATE OR REPLACE FUNCTION public.app_approval_action(staff uuid, request_id uuid, payload jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare op text:=payload->>'action'; actor profiles; s settlement_cases; old_s settlement_cases; b bills; first_bill bills;
 ids uuid[]; case_id uuid; entry jsonb; form jsonb:=coalesce(payload->'details','{}'); prior desk_operations; f jsonb; responsible profiles; amount numeric;
 person jsonb:='{}'; code text; emp employees; approver boolean;
begin
 perform gate_lock(); perform app_set_actor(staff);
 select * into actor from profiles where id=staff;
 -- A BP Manager approves too, but only requests made of BP bills; the check below hides any other from them.
 approver:=(actor.role='team_leader' and actor.can_approve) or (actor.role='bp_team_leader' and actor.manager);
 if request_id is null then raise exception 'Request reference required'; end if;
 select * into prior from desk_operations where id=request_id;
 if found then if prior.staff_id<>staff or prior.payload<>payload then raise exception 'Request reference already used'; end if; return; end if;
 if op not in ('save_request','submit_request','approve_request','return_request','acknowledge_request','add_followup','set_bill_route','issue_receipt') or op is null then raise exception 'Unknown approval action'; end if;
 if jsonb_typeof(form)<>'object' or length(form::text)>12000 or length(payload::text)>60000 then raise exception 'Invalid form details'; end if;
 case_id:=nullif(payload->>'settlementId','')::uuid;
 if case_id is not null then
  select * into s from settlement_cases where id=case_id for update;
  if s.id is null then raise exception 'Request not found'; end if;
  if (payload->>'revision')::integer is distinct from s.revision then raise exception 'Request changed. Refresh before continuing.'; end if;
  if actor.role in ('team_leader','cashier','bp_team_leader') and exists(select 1 from bills bb join profiles pr on pr.id=bb.uploaded_by where bb.settlement_id=s.id and pr.branch_id is distinct from actor.branch_id) then raise exception 'Request not found'; end if;
  if actor.role='bp_team_leader' and exists(select 1 from bills bb left join profiles pr on pr.id=bb.uploaded_by where bb.settlement_id=s.id and pr.role is distinct from 'service_advisor_bp') then raise exception 'Request not found'; end if;
 end if;
 old_s:=s;
 if op='set_bill_route' then
  select * into b from bills where id=(payload->>'target')::uuid for update;
  if actor.role not in ('service_advisor','accessories','counter_sale','service_advisor_bp') or b.id is null or b.uploaded_by is distinct from staff or b.settlement_id is not null
   or exists(select 1 from uploads where id=b.upload_id and confirmed_at is not null) then raise exception 'Only your unsubmitted ordinary bill can be classified'; end if;
  update bills set payment_route='ordinary' where id=b.id;
  ids:=array[b.id];
 elsif op in ('save_request','approve_request') then
  if op='save_request' and (actor.role not in ('service_advisor','accessories','counter_sale','service_advisor_bp') or (s.id is not null and (s.recorded_by is distinct from staff or s.state not in ('draft','returned') or s.revoked))) then raise exception 'Advisor draft required'; end if;
  if op='approve_request' and (not approver or s.id is null or s.state<>'pending' or s.revoked) then raise exception 'Pending request and an approval-authorized Team Leader required'; end if;
  if payload->>'kind' not in ('insurance','credit') or payload->>'kind' is null then raise exception 'Select insurance or credit'; end if;
  if jsonb_typeof(payload->'entries') is distinct from 'array' or jsonb_array_length(payload->'entries') not between 1 and 100 then raise exception 'Select between 1 and 100 bills'; end if;
  select array_agg((value->>'billId')::uuid) into ids from jsonb_array_elements(payload->'entries');
  if cardinality(ids)<>(select count(distinct id) from unnest(ids) id) then raise exception 'Duplicate bill'; end if;
  -- An advisor may take bills off their own draft or returned request, never add to it.
  if s.id is not null and (s.kind<>payload->>'kind' or (op='approve_request' and cardinality(ids)<>(select count(*) from bills where settlement_id=s.id)) or exists(select 1 from unnest(ids) chosen where not exists(select 1 from bills where id=chosen and settlement_id=s.id))) then raise exception 'Request bill selection is locked'; end if;
  select * into first_bill from bills where id=ids[1];
  for entry in select value from jsonb_array_elements(payload->'entries') loop
   select * into b from bills where id=(entry->>'billId')::uuid for update;
   if b.id is null or b.cancelled_at is not null or (op='save_request' and b.uploaded_by is distinct from staff) or b.amount_paise is null
    or exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used')
    then raise exception 'Select your readable available invoices'; end if;
   if b.customer_id is distinct from first_bill.customer_id or (b.id<>first_bill.id and (b.customer_id is null or gate_vehicle(first_bill.vehicle_no_display)='' or gate_vehicle(b.vehicle_no_display)<>gate_vehicle(first_bill.vehicle_no_display))) then raise exception 'Select one customer and vehicle'; end if;
   if b.settlement_id is not null and b.settlement_id is distinct from s.id and exists(select 1 from settlement_cases where id=b.settlement_id and not revoked) then raise exception 'Correct the existing request first'; end if;
   if s.id is null and b.settlement_id is null and exists(select 1 from payments where bill_id=b.id and not is_archived) then raise exception 'Correct existing collections before starting a request'; end if;
   if jsonb_typeof(entry->case when payload->>'kind'='insurance' then 'insurerPaise' else 'creditPaise' end) is distinct from 'number' then raise exception 'Requested amount required'; end if;
   amount:=(entry->>case when payload->>'kind'='insurance' then 'insurerPaise' else 'creditPaise' end)::numeric;
   if amount<>trunc(amount) or amount<0 or amount>b.amount_paise then raise exception 'Invalid requested amount'; end if;
  end loop;
  select * into responsible from profiles where id=(form->>'responsibleStaffId')::uuid and role in ('service_advisor','accessories','counter_sale','service_advisor_bp') and active and branch_id is not distinct from actor.branch_id;
  if responsible.id is null then raise exception 'Choose an active advisor to follow up'; end if;
  -- Credit is given on a staff member's responsibility. Whether the ID is on the employee list is decided here, never by the client.
  if payload->>'kind'='credit' then
   code:=employee_key(form->>'employeeId');
   if op='approve_request' and code<>'' and code=s.details->>'employeeId' and s.details->>'employeeListed'='true' then
    -- The person stays as sent, even if the list has changed since.
    person:=jsonb_build_object('employeeId',code,'employeeName',s.details->>'employeeName','employeeDepartment',s.details->>'employeeDepartment','employeeBranch',s.details->>'employeeBranch','employeeListed',true);
   else
    select * into emp from employees where id=code;
    person:=case when emp.id is not null
     then jsonb_build_object('employeeId',emp.id,'employeeName',emp.name,'employeeDepartment',emp.department,'employeeBranch',emp.branch,'employeeListed',true)
     else jsonb_build_object('employeeId',left(code,20),'employeeName',left(trim(coalesce(form->>'employeeName','')),100),'employeeListed',false) end;
   end if;
  end if;
  -- Approval identity is exclusively server-derived; clients cannot submit signature fields.
  form:=jsonb_build_object('insurer',form->>'insurer','contactPerson',form->>'contactPerson','contactNumber',form->>'contactNumber',
   'responsibleStaffId',responsible.id,'responsibleStaff',responsible.full_name,'dueDate',form->>'dueDate','remarks',form->>'remarks') || person;
  if s.id is null then
   insert into settlement_cases(id,kind,details,recorded_by,advisor_name,state,proposal)
    values(request_id,payload->>'kind',form,staff,actor.full_name,'draft',payload->'entries') returning * into s;
   update bills set settlement_id=s.id,payment_route=s.kind where id=any(ids);
  else
   update settlement_cases set details=form,proposal=payload->'entries',revision=revision+1,state=case when op='save_request' then 'draft' else state end where id=s.id returning * into s;
   if op='save_request' then
    with dropped as (
     update bills set settlement_id=null,customer_share_paise=null,credit_limit_paise=null,
      payment_route=case when exists(select 1 from uploads u where u.id=bills.upload_id and u.confirmed_at is not null) then 'ordinary' end
      where settlement_id=s.id and not(id=any(ids)) returning id)
    insert into audit_events(actor_id,bill_id,action,detail) select staff,dropped.id,'removed_from_request',jsonb_build_object('settlementId',s.id) from dropped;
   end if;
  end if;
  if op='approve_request' then
   perform validate_approval(s.id);
   if exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then raise exception 'Submit all uploads first'; end if;
   update settlement_cases set state='approved',approved_by=staff,approved_name=actor.full_name,
    approved_title=case when actor.role='bp_team_leader' then 'BP Manager' when actor.manager then 'Service Manager' else 'Team Leader' end,approved_at=clock_timestamp(),
    approved_snapshot=jsonb_build_object('details',details,'entries',proposal,'bills',(select jsonb_agg(to_jsonb(b)) from bills b where settlement_id=s.id)) where id=s.id;
   update bills b set customer_share_paise=case when s.kind='insurance' then b.amount_paise-(e->>'insurerPaise')::bigint else null end,
    credit_limit_paise=case when s.kind='credit' then (e->>'creditPaise')::bigint else null end
    from jsonb_array_elements(s.proposal) e where b.id=(e->>'billId')::uuid;
  end if;
 else
  if s.id is null then raise exception 'Request not found'; end if;
  select array_agg(id) into ids from bills where settlement_id=s.id;
  if op='submit_request' then
   if actor.role not in ('service_advisor','accessories','counter_sale','service_advisor_bp') or s.recorded_by is distinct from staff or s.state not in ('draft','returned') or s.revoked then raise exception 'Advisor draft required'; end if;
   if exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then raise exception 'Submit all uploads first'; end if;
   perform validate_approval(s.id);
   update settlement_cases set state='pending',submitted_snapshot=jsonb_build_object('details',details,'entries',proposal),revision=revision+1 where id=s.id;
  elsif op='return_request' then
   if not approver or s.state<>'pending' or s.revoked then raise exception 'Pending request and an approval-authorized Team Leader required'; end if;
   if nullif(trim(payload->>'reason'),'') is null then raise exception 'Return reason required'; end if;
   update settlement_cases set state='returned',return_reason=payload->>'reason',revision=revision+1 where id=s.id;
  elsif op='acknowledge_request' then
   if actor.role<>'cashier' or not case_approved(s.id) then raise exception 'TL approval and cashier required'; end if;
   update settlement_cases set acknowledged_at=coalesce(acknowledged_at,clock_timestamp()),revision=revision+1 where id=s.id;
   update bills set approval_status='approved',approved_by=coalesce(approved_by,staff),approved_at=coalesce(approved_at,clock_timestamp()) where settlement_id=s.id;
  elsif op='add_followup' then
   if not approver or not case_approved(s.id) then raise exception 'Approved case and an approval-authorized Team Leader required'; end if;
   f:=payload->'followup';
   if jsonb_typeof(f) is distinct from 'object' or length(f::text)>4000 or nullif(trim(f->>'contact'),'') is null or nullif(trim(f->>'note'),'') is null then raise exception 'Contact and follow-up note required'; end if;
   if nullif(f->>'nextDate','') is not null then perform (f->>'nextDate')::date; end if;
   if nullif(f->>'promisedDate','') is not null then perform (f->>'promisedDate')::date; end if;
   f:=jsonb_build_object('contact',f->>'contact','note',f->>'note','nextDate',f->>'nextDate','promisedDate',f->>'promisedDate','actorName',actor.full_name,'createdAt',clock_timestamp(),'id',request_id);
   update settlement_cases set followups=followups || jsonb_build_array(f),revision=revision+1 where id=s.id;
  elsif op='issue_receipt' then
   if not approver or not case_approved(s.id) then raise exception 'Approved case and an approval-authorized Team Leader required'; end if;
   -- Every bill in the case must be fully paid (or a no-collection supporting note) before a receipt proves anything.
   if exists(select 1 from bills b where b.settlement_id=s.id and not (
    (b.amount_paise is null and b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') and b.amount_evidence like 'No monetary total stated;%')
    or (b.amount_paise is not null and b.approval_status='approved' and b.amount_paise=(select coalesce(sum(p.amount_paise),0) from payments p where p.bill_id=b.id and not p.is_archived))
   )) then raise exception 'Every bill in this case must be fully paid first'; end if;
   if s.receipt_number is null then
    update settlement_cases set receipt_number=nextval('settlement_receipt_seq'),receipt_issued_at=clock_timestamp(),receipt_issued_by=staff,revision=revision+1 where id=s.id returning * into s;
   end if;
  end if;
 end if;
 insert into desk_operations(id,staff_id,payload) values(request_id,staff,payload);
 insert into audit_events(actor_id,bill_id,action,detail) select staff,id,op,jsonb_build_object('requestId',request_id,'before',to_jsonb(old_s),'request',payload,'after',(select to_jsonb(sc) from settlement_cases sc where sc.id=s.id)) from unnest(ids) id;
end $function$;

CREATE OR REPLACE FUNCTION public.app_find_employee(staff uuid, employee_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
 if not exists(select 1 from profiles where id = staff and active
  and (role in ('service_advisor','service_advisor_bp','accessories','counter_sale','team_leader') or (role = 'bp_team_leader' and manager)))
 then raise exception 'Advisor or Team Leader role required' using errcode = '42501'; end if;
 return (select to_jsonb(e) from employees e where e.id = employee_key(employee_id));
end $function$;

CREATE OR REPLACE FUNCTION public.app_staff_account(actor uuid, operation text, target uuid DEFAULT NULL::uuid, new_hash text DEFAULT NULL::text, login_id text DEFAULT NULL::text, name text DEFAULT NULL::text, role_name text DEFAULT NULL::text, enabled boolean DEFAULT NULL::boolean, branch_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare a profiles; result uuid := target; existing profiles; asked text := role_name; is_manager boolean := coalesce(role_name in ('service_manager','bp_manager'), false); broken text; begin
 -- Each manager is the matching leader role with manager set, so every other rule already covers them.
 role_name := case role_name when 'service_manager' then 'team_leader' when 'bp_manager' then 'bp_team_leader' else role_name end;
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
  insert into profiles(staff_id,full_name,role,must_change_password,branch_id,manager)
  values(login_id,trim(name),role_name,false,branch_id,is_manager) returning id into result;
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
  -- A manager always approves, even if this account was oversight only before.
  update profiles set role=role_name, manager=is_manager, can_approve=can_approve or is_manager where id=result;
 else
  insert into staff_credentials(staff_id,password_hash) values(result,new_hash)
  on conflict(staff_id) do update set password_hash=excluded.password_hash;
  update profiles set must_change_password=(operation = 'reset_staff') where id=result;
 end if;
 insert into audit_events(actor_id,action,detail)
 values(actor,operation,jsonb_build_object('target',result,'active',enabled,'role',asked));
 return result;
exception when unique_violation then
 get stacked diagnostics broken = constraint_name;
 if broken = 'one_active_manager' then raise exception 'This branch already has an active account of this manager type. Disable that one first.' using errcode = '23505'; end if;
 raise;
end $function$;

CREATE OR REPLACE FUNCTION public.desk_snapshot()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
     and (up.role='service_advisor' or b.settlement_id is not null
          or (u.confirmed_at is not null and exists(select 1 from profiles me where me.id=app_actor_id() and me.can_approve)
              and (up.role='counter_sale' or b.cancelled_by=app_actor_id() or (up.role='service_advisor_bp' and bill_cancel_by(b.id)='team_leader')))))
 or (public.current_role()='accessories' and up.role='accessories' and u.confirmed_at is not null and up.branch_id is not distinct from public.current_branch_id()
     and exists(select 1 from profiles me where me.id=app_actor_id() and me.can_cancel_accessories))
 or (public.current_role()='bp_team_leader' and up.role='service_advisor_bp' and up.branch_id is not distinct from public.current_branch_id())
 ) select jsonb_build_object('as_of',now(),
 'bills',coalesce((select jsonb_agg(to_jsonb(b)||jsonb_build_object('settlement',(select to_jsonb(s) from settlement_cases s where s.id=b.settlement_id),
 'group',(select to_jsonb(g) from bill_groups g where g.id=b.group_id),
 'cancel_by',case when public.current_role() in ('team_leader','bp_team_leader','accessories') then bill_cancel_by(b.id) end,
 'replaced_by',(select jsonb_build_object('id',r.id,'reference',r.invoice_reference) from bills r where r.replaces_bill_id=b.id and r.cancelled_at is null order by r.created_at desc limit 1),
 'replaces',(select jsonb_build_object('id',o.id,'reference',o.invoice_reference,'cancelled',o.cancelled_at is not null) from bills o where o.id=b.replaces_bill_id),
 'gate_completed',exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used'),
 'uploads',jsonb_build_object('original_filename',u.original_filename,'confirmed_at',u.confirmed_at,'file_hash',u.file_hash)) order by b.created_at desc) from visible b join uploads u on u.id=b.upload_id),'[]'),
 'payments',coalesce((select jsonb_agg(p order by p.occurred_at desc) from payments p where bill_id in(select id from visible)),'[]'),
 'audit',coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where public.current_role()='super_admin' or bill_id in(select id from visible)),'[]'),
 'staff',coalesce((select jsonb_agg(p) from profiles p where public.current_role()='super_admin'
  or (public.current_role()='accounts_head' and public.current_branch_id() is null)
  or (public.current_role() in ('cashier','team_leader','accounts_head') and p.branch_id is not distinct from public.current_branch_id())
  or (public.current_role() in ('service_advisor','accessories','counter_sale','service_advisor_bp') and (p.id=app_actor_id() or (p.role in ('service_advisor','accessories','counter_sale','service_advisor_bp','team_leader') and p.branch_id is not distinct from public.current_branch_id())))
  or (public.current_role()='bp_team_leader' and p.branch_id is not distinct from public.current_branch_id()
   and (p.role='service_advisor_bp' or (p.role in ('service_advisor','accessories','counter_sale') and exists(select 1 from profiles me where me.id=app_actor_id() and me.manager))))),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$function$;

notify pgrst, 'reload schema';
commit;
