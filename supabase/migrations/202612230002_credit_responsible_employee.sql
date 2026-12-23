begin;

-- Credit is only given on a Nippon employee's responsibility. The advisor enters that
-- person's employee ID, the name comes from the company list, and the Team Leader sees
-- both before approving. An ID missing from the list is allowed with a typed name and is
-- marked, so a new joiner does not block a request.

-- The company list. Loaded separately: names of staff do not belong in the code.
create table public.employees (
 id text primary key check (id ~ '^[A-Z0-9]{1,20}$'),
 name text not null check (trim(name) <> ''),
 department text not null default '',
 branch text not null default ''
);
alter table public.employees enable row level security;
revoke all on public.employees from public, anon, authenticated;
grant select, insert, update, delete on public.employees to service_role;

create or replace function public.employee_key(value text) returns text language sql immutable set search_path = public as $$
 select upper(regexp_replace(coalesce(value, ''), '[^A-Za-z0-9]', '', 'g'))
$$;

-- One person at a time, for the ID typed. The list itself is never sent to a browser.
create or replace function public.app_find_employee(staff uuid, employee_id text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
 if not exists(select 1 from profiles where id = staff and active and role in ('service_advisor','service_advisor_bp','accessories','counter_sale','team_leader'))
 then raise exception 'Advisor or Team Leader role required' using errcode = '42501'; end if;
 return (select to_jsonb(e) from employees e where e.id = employee_key(employee_id));
end $$;

CREATE OR REPLACE FUNCTION public.validate_approval(target uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare s settlement_cases; b bills; e jsonb; amount bigint; n integer; begin
 select * into s from settlement_cases where id=target;
 if s.id is null then raise exception 'Request not found'; end if;
 if nullif(trim(s.details->>'contactPerson'),'') is null or coalesce(s.details->>'contactNumber','') !~ '^\+?[0-9 ()-]{7,40}$'
 or nullif(s.details->>'dueDate','') is null or (s.details->>'dueDate') !~ '^\d{4}-\d{2}-\d{2}$'
 then raise exception 'Contact and due date required'; end if;
 if (s.details->>'dueDate')::date < (now() at time zone 'Asia/Kolkata')::date then raise exception 'Choose a current or future due date'; end if;
 if not exists(select 1 from profiles where id=(s.details->>'responsibleStaffId')::uuid and role in ('service_advisor','accessories','counter_sale','service_advisor_bp') and active) then raise exception 'Choose an active advisor to follow up'; end if;
 if s.kind='credit' and nullif(trim(s.details->>'remarks'),'') is null then raise exception 'Credit reason required'; end if;
 if s.kind='credit' then
  if coalesce(s.details->>'employeeId','')='' then raise exception 'Enter the Nippon employee ID of the person responsible for the money. Refresh the page if you cannot see that field.'; end if;
  if s.details->>'employeeListed' is distinct from 'true' then
   if s.details->>'employeeId' ~ '^[0-9]{6,}$' then raise exception 'That looks like a BillDesk login number. Enter the short Nippon employee ID instead.'; end if;
   if nullif(trim(s.details->>'employeeName'),'') is null then raise exception 'This employee ID is not on the list. Enter the person''s full name as well.'; end if;
  end if;
 end if;
 if s.kind='insurance' and nullif(trim(s.details->>'insurer'),'') is null then raise exception 'Insurer name required'; end if;
 select count(*) into n from bills where settlement_id=s.id;
 if n=0 or n<>jsonb_array_length(s.proposal) then raise exception 'Select bills for this request'; end if;
 for b in select * from bills where settlement_id=s.id loop
  if b.cancelled_at is not null then raise exception 'A cancelled bill cannot be on a request'; end if;
  if b.amount_paise is null or b.invoice_date is null or nullif(trim(b.invoice_reference),'') is null then raise exception 'Readable invoice total, date and number required'; end if;
  select value into e from jsonb_array_elements(s.proposal) where value->>'billId'=b.id::text;
  if e is null then raise exception 'Request bill mismatch'; end if;
  if jsonb_typeof(e->case when s.kind='insurance' then 'insurerPaise' else 'creditPaise' end) is distinct from 'number' then raise exception 'Requested amount required'; end if;
  if (e->>case when s.kind='insurance' then 'insurerPaise' else 'creditPaise' end)::numeric<>trunc((e->>case when s.kind='insurance' then 'insurerPaise' else 'creditPaise' end)::numeric) then raise exception 'Invalid requested amount'; end if;
  amount:=(e->>case when s.kind='insurance' then 'insurerPaise' else 'creditPaise' end)::bigint;
  if amount<0 or amount>b.amount_paise then raise exception 'Requested amount must fit invoice total'; end if;
  if s.kind='insurance' then
   if amount<(select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and not is_archived and payer='insurer')
   or b.amount_paise-amount<(select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and not is_archived and payer='customer') then raise exception 'Split must cover existing receipts'; end if;
  elsif amount>b.amount_paise-(select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and not is_archived)
   or (select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and not is_archived and payer='insurer')<>0 then raise exception 'Credit must fit outstanding customer balance'; end if;
 end loop;
end $function$;

CREATE OR REPLACE FUNCTION public.app_approval_action(staff uuid, request_id uuid, payload jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare op text:=payload->>'action'; actor profiles; s settlement_cases; old_s settlement_cases; b bills; first_bill bills;
 ids uuid[]; case_id uuid; entry jsonb; form jsonb:=coalesce(payload->'details','{}'); prior desk_operations; f jsonb; responsible profiles; amount numeric;
 person jsonb:='{}'; code text; emp employees;
begin
 perform gate_lock(); perform app_set_actor(staff);
 select * into actor from profiles where id=staff;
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
  if actor.role in ('team_leader','cashier') and exists(select 1 from bills bb join profiles pr on pr.id=bb.uploaded_by where bb.settlement_id=s.id and pr.branch_id is distinct from actor.branch_id) then raise exception 'Request not found'; end if;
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
  if op='approve_request' and (actor.role<>'team_leader' or not actor.can_approve or s.id is null or s.state<>'pending' or s.revoked) then raise exception 'Pending request and an approval-authorized Team Leader required'; end if;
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
   update settlement_cases set state='approved',approved_by=staff,approved_name=actor.full_name,approved_at=clock_timestamp(),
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
   if actor.role<>'team_leader' or not actor.can_approve or s.state<>'pending' or s.revoked then raise exception 'Pending request and an approval-authorized Team Leader required'; end if;
   if nullif(trim(payload->>'reason'),'') is null then raise exception 'Return reason required'; end if;
   update settlement_cases set state='returned',return_reason=payload->>'reason',revision=revision+1 where id=s.id;
  elsif op='acknowledge_request' then
   if actor.role<>'cashier' or not case_approved(s.id) then raise exception 'TL approval and cashier required'; end if;
   update settlement_cases set acknowledged_at=coalesce(acknowledged_at,clock_timestamp()),revision=revision+1 where id=s.id;
   update bills set approval_status='approved',approved_by=coalesce(approved_by,staff),approved_at=coalesce(approved_at,clock_timestamp()) where settlement_id=s.id;
  elsif op='add_followup' then
   if actor.role<>'team_leader' or not actor.can_approve or not case_approved(s.id) then raise exception 'Approved case and an approval-authorized Team Leader required'; end if;
   f:=payload->'followup';
   if jsonb_typeof(f) is distinct from 'object' or length(f::text)>4000 or nullif(trim(f->>'contact'),'') is null or nullif(trim(f->>'note'),'') is null then raise exception 'Contact and follow-up note required'; end if;
   if nullif(f->>'nextDate','') is not null then perform (f->>'nextDate')::date; end if;
   if nullif(f->>'promisedDate','') is not null then perform (f->>'promisedDate')::date; end if;
   f:=jsonb_build_object('contact',f->>'contact','note',f->>'note','nextDate',f->>'nextDate','promisedDate',f->>'promisedDate','actorName',actor.full_name,'createdAt',clock_timestamp(),'id',request_id);
   update settlement_cases set followups=followups || jsonb_build_array(f),revision=revision+1 where id=s.id;
  elsif op='issue_receipt' then
   if actor.role<>'team_leader' or not actor.can_approve or not case_approved(s.id) then raise exception 'Approved case and an approval-authorized Team Leader required'; end if;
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

revoke all on function public.employee_key(text), public.app_find_employee(uuid, text) from public, anon, authenticated;
grant execute on function public.app_find_employee(uuid, text) to service_role;

notify pgrst, 'reload schema';
commit;
