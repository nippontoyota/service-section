-- Cross-department multi-bill declaration ("2-INVOICE/SER/B&P/ACC" convention).
-- Any uploader-role staff who interacts with the customer first can declare
-- that the customer has other bills coming from other departments, for the
-- same customer + vehicle, this visit. Later uploads for the same customer
-- and vehicle auto-join the open group. Cashier payment on a grouped bill is
-- held until every declared bill is in (declared_total reached) or any
-- uploader with a bill in the group manually releases it.
begin;

create table public.bill_groups (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null,
  vehicle text not null,
  status text not null default 'waiting' check (status in ('waiting','complete')),
  declared_departments text[] not null,
  declared_total integer not null check (declared_total between 2 and 10),
  declared_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  completed_by uuid references public.profiles(id),
  release_reason text
);
-- Mirrors gate_pass_active_vehicle: at most one open group per customer+vehicle.
create unique index bill_groups_active_vehicle on public.bill_groups(customer_id, vehicle) where status = 'waiting';

alter table public.bills add column group_id uuid references public.bill_groups(id);

create or replace function public.app_bill_group_check_complete(target_group uuid) returns void
language plpgsql set search_path = public as $$
declare g bill_groups; n integer; begin
 select * into g from bill_groups where id = target_group for update;
 if g.id is null or g.status <> 'waiting' then return; end if;
 select count(*) into n from bills where group_id = g.id;
 if n >= g.declared_total then
  update bill_groups set status = 'complete', completed_at = now() where id = g.id;
  insert into audit_events(actor_id,action,detail) values(null,'bill_group_complete',jsonb_build_object('groupId',g.id,'bills',n));
 end if;
end $$;

create or replace function public.app_bill_group_declare(staff uuid, bill_id uuid, has_other_bills boolean, departments text[] default null, total_count integer default null)
returns bills language plpgsql security definer set search_path = public as $$
declare b bills; v text; existing_group bill_groups; new_group_id uuid; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then raise exception 'Service advisor role required' using errcode = '42501'; end if;
 select * into b from bills where id = bill_id and uploaded_by = staff for update;
 if b.id is null then raise exception 'Bill not found' using errcode = 'P0002'; end if;
 if b.group_id is not null then return b; end if;
 v := gate_vehicle(b.vehicle_no_display);
 if v = '' then return b; end if;
 select * into existing_group from bill_groups where customer_id = b.customer_id and vehicle = v and status = 'waiting' for update;
 if existing_group.id is not null then
  new_group_id := existing_group.id;
  update bills set group_id = new_group_id where id = b.id;
  insert into audit_events(actor_id,bill_id,action,detail) values(staff,b.id,'joined_bill_group',jsonb_build_object('groupId',new_group_id));
 elsif has_other_bills then
  if departments is null or array_length(departments,1) is null or array_length(departments,1) > 4
   or not (departments <@ array['service_advisor','service_advisor_bp','accessories','counter_sale']::text[])
   or array_length(array(select distinct unnest(departments)),1) <> array_length(departments,1) then
   raise exception 'Select which departments have the other bills' using errcode = '22023';
  end if;
  if total_count is null or total_count < 2 or total_count > 10 then raise exception 'Enter how many invoices this customer has, between 2 and 10' using errcode = '22023'; end if;
  insert into bill_groups(customer_id,vehicle,declared_departments,declared_total,declared_by)
   values(b.customer_id,v,departments,total_count,staff) returning id into new_group_id;
  update bills set group_id = new_group_id where id = b.id;
  insert into audit_events(actor_id,bill_id,action,detail) values(staff,b.id,'declared_bill_group',jsonb_build_object('groupId',new_group_id,'departments',departments,'totalCount',total_count));
 else
  return b;
 end if;
 perform app_bill_group_check_complete(new_group_id);
 select * into b from bills where id = b.id;
 return b;
end $$;

create or replace function public.app_bill_group_release(staff uuid, target_group uuid, reason text) returns void
language plpgsql security definer set search_path = public as $$
declare g bill_groups; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then raise exception 'Service advisor role required' using errcode = '42501'; end if;
 select * into g from bill_groups where id = target_group for update;
 if g.id is null or g.status <> 'waiting' then raise exception 'Group not found or already released' using errcode = 'P0002'; end if;
 if not exists(select 1 from bills where group_id = g.id and uploaded_by = staff) then raise exception 'Only staff with a bill in this group can release it' using errcode = '42501'; end if;
 if nullif(trim(reason),'') is null then raise exception 'Reason required to release before all bills are in' using errcode = '22023'; end if;
 update bill_groups set status = 'complete', completed_at = now(), completed_by = staff, release_reason = trim(reason) where id = g.id;
 insert into audit_events(actor_id,action,detail) values(staff,'bill_group_released',jsonb_build_object('groupId',g.id,'reason',trim(reason)));
end $$;

-- Widen the confirm-upload chain with a mandatory per-bill declaration. All
-- three signatures change (new declarations param), so the old overloads
-- must be dropped first or they would linger alongside the new ones.
drop function if exists public.app_confirm_upload_before_optional_tokens(uuid,uuid,jsonb,jsonb,boolean);
drop function if exists public.app_confirm_upload_before_tl(uuid,uuid,jsonb,jsonb,boolean);
drop function if exists public.app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean);

create or replace function public.app_confirm_upload_before_optional_tokens(staff uuid, target uuid, tokens jsonb, contacts jsonb, require_token boolean default false, declarations jsonb default '{}')
returns uploads language plpgsql security definer set search_path = public as $$
declare u public.uploads; entry record; b public.bills; choice jsonb; decl jsonb; dept_arr text[];
begin perform public.gate_lock();
  perform public.app_set_actor(staff);
  if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then
    raise exception 'Service advisor role required' using errcode = '42501';
  end if;
  select * into u from public.uploads where id = target and uploaded_by = staff for update;
  if not found then raise exception 'Upload not found' using errcode = 'P0002'; end if;
  if u.status = 'confirmed' and u.confirmed_at is not null then return u; end if;
  if u.status <> 'review' or u.confirmed_at is not null or u.file_hash is null or u.file_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Upload must finish processing before submission' using errcode = '55000';
  end if;
  if not exists(select 1 from public.bills where upload_id = target) then
    raise exception 'Upload has no extracted bills to submit' using errcode = '55000';
  end if;
  if tokens is null or jsonb_typeof(tokens) <> 'object' then
    raise exception 'Invalid token numbers' using errcode = '22023';
  end if;
  if contacts is null or jsonb_typeof(contacts) <> 'object' then
    raise exception 'Review the WhatsApp choice for every bill' using errcode = '22023';
  end if;
  if declarations is null or jsonb_typeof(declarations) <> 'object' then
    raise exception 'Say whether this customer has other bills for every invoice' using errcode = '22023';
  end if;
  for entry in select * from jsonb_each(tokens) loop
    if jsonb_typeof(entry.value) not in ('string','null') or length(trim(entry.value #>> '{}')) > 30
       or not exists(select 1 from public.bills where upload_id = target and id::text = entry.key) then
      raise exception 'Invalid token number or bill' using errcode = '22023';
    end if;
  end loop;
  for entry in select * from jsonb_each(contacts) loop
    if not exists(select 1 from public.bills where upload_id = target and id::text = entry.key) then
      raise exception 'Invalid contact bill' using errcode = '22023';
    end if;
  end loop;
  for b in select * from public.bills where upload_id = target for update loop
    choice := contacts -> b.id::text;
    if choice is null or jsonb_typeof(choice) <> 'object'
       or jsonb_typeof(choice -> 'skipWhatsApp') is distinct from 'boolean' then
      raise exception 'Choose WhatsApp or explicitly skip it for every bill' using errcode = '22023';
    end if;
    if not (choice ->> 'skipWhatsApp')::boolean and (
      jsonb_typeof(choice -> 'phone') is distinct from 'string'
      or (choice ->> 'phone') !~ '^\+[1-9][0-9]{7,14}$'
    ) then raise exception 'Valid customer WhatsApp number required' using errcode = '22023'; end if;
    if require_token is true and nullif(trim(case when tokens ? b.id::text then tokens ->> b.id::text else b.token_number end),'') is null then
      raise exception 'Token number is required for every bill at this branch' using errcode = '22023';
    end if;
    update public.bills set
      token_number = case when tokens ? b.id::text then nullif(trim(tokens ->> b.id::text),'') else token_number end,
      customer_phone = case when (choice ->> 'skipWhatsApp')::boolean then null else choice ->> 'phone' end
    where id = b.id;
    -- Mandatory "2-invoice" declaration, skipped only for supporting notes
    -- (warranty/AMC notes with no monetary total), same predicate app_confirm_upload uses.
    if not (b.amount_paise is null
      and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%')
      and b.amount_evidence like 'No monetary total stated;%') then
      decl := declarations -> b.id::text;
      if decl is null or jsonb_typeof(decl) <> 'object' or jsonb_typeof(decl -> 'hasOtherBills') is distinct from 'boolean' then
        raise exception 'Say whether this customer has other bills for every invoice' using errcode = '22023';
      end if;
      if (decl ->> 'hasOtherBills')::boolean then
        if jsonb_typeof(decl -> 'departments') is distinct from 'array' then raise exception 'Select which departments have the other bills' using errcode = '22023'; end if;
        select array_agg(value) into dept_arr from jsonb_array_elements_text(decl -> 'departments') value;
        perform app_bill_group_declare(staff, b.id, true, dept_arr, (decl ->> 'totalCount')::integer);
      else
        perform app_bill_group_declare(staff, b.id, false, null, null);
      end if;
    end if;
  end loop;

  update public.uploads set status = 'confirmed', confirmed_at = now() where id = target returning * into u;
  insert into public.audit_events(bill_id,actor_id,action,detail)
    select id,staff,'submitted',jsonb_build_object('token_number',token_number) from public.bills where upload_id = target;
  insert into public.audit_events(bill_id,actor_id,action,detail)
    select id,staff,'whatsapp_skipped','{}'::jsonb from public.bills
    where upload_id = target and (contacts -> id::text ->> 'skipWhatsApp')::boolean;
  return u;
end $$;

create or replace function public.app_confirm_upload_before_tl(staff uuid, target uuid, tokens jsonb default '{}', contacts jsonb default '{}', require_token boolean default false, declarations jsonb default '{}')
returns uploads language sql security definer set search_path = public as $$
 select app_confirm_upload_before_optional_tokens(staff,target,tokens,contacts,false,declarations)
$$;

create or replace function public.app_confirm_upload(staff uuid,target uuid,tokens jsonb default '{}',contacts jsonb default '{}',require_token boolean default false,declarations jsonb default '{}')
returns uploads language plpgsql security definer set search_path=public as $$
declare result uploads; existing uploads; s settlement_cases; tb bills; eff_token text; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then raise exception 'Service advisor role required'; end if;
 select * into existing from uploads where id=target and uploaded_by=staff;
 if existing.id is null then raise exception 'Upload not found' using errcode='P0002'; end if;
 if existing.status='confirmed' and existing.confirmed_at is not null then return existing; end if;
 update bills set payment_route='ordinary' where upload_id=target and uploaded_by=staff and amount_paise is null
  and (field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or field_confidence->'document'->>'billType' like 'Extended warranty%')
  and amount_evidence like 'No monetary total stated;%';
 if exists(select 1 from bills where upload_id=target and payment_route is null) then raise exception 'Choose ordinary payment, insurance or credit for every invoice before submitting'; end if;
 for tb in select * from bills where upload_id=target loop
  eff_token:=nullif(trim(coalesce(tokens->>tb.id::text,tb.token_number)),'');
  if eff_token is not null and exists(
   select 1 from bills other left join uploads ou on ou.id=other.upload_id left join profiles op on op.id=other.uploaded_by
   where other.id<>tb.id
    and not (other.customer_id is not null and other.customer_id=tb.customer_id)
    and nullif(trim(case when other.upload_id=target then coalesce(tokens->>other.id::text,other.token_number) else other.token_number end),'')=eff_token
    and (other.upload_id=target or (ou.confirmed_at is not null and (ou.confirmed_at at time zone 'Asia/Kolkata')::date=(now() at time zone 'Asia/Kolkata')::date))
    and op.branch_id is not distinct from public.current_branch_id()
  ) then
   raise exception 'Token % is already assigned to a different customer''s bill submitted today. Enter the correct token number.',eff_token using errcode='22023';
  end if;
 end loop;
 for s in select distinct sc.* from settlement_cases sc join bills b on b.settlement_id=sc.id where b.upload_id=target and sc.state in ('draft','returned') loop perform validate_approval(s.id); end loop;
 result:=app_confirm_upload_before_tl(staff,target,tokens,contacts,require_token,declarations);
 for s in select distinct sc.* from settlement_cases sc join bills b on b.settlement_id=sc.id where b.upload_id=target and sc.state in ('draft','returned') loop
  if not exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then
   perform app_approval_action(staff,gen_random_uuid(),jsonb_build_object('action','submit_request','settlementId',s.id,'revision',s.revision));
  end if;
 end loop;
 return result;
end $$;

-- Cashier-payment hold: block actual money movement on a bill whose group
-- hasn't reached its declared total yet (and hasn't been manually released).
create or replace function public.desk_action_before_tl(action text, target uuid, reason text default ''::text, payment_method text default ''::text, transaction_id text default null::text)
returns void language plpgsql security definer set search_path = 'public' as $$
declare p payments; b bills; received bigint; actor uuid:=app_actor_id(); begin
 perform gate_lock();
 if action='reverse' then
  if public.current_role()<>'super_admin' or length(trim(reason))<3 then raise exception 'Admin and reversal reason required'; end if;
  select * into p from payments where id=target and not is_archived and source<>'reversal';
  if p.id is null then raise exception 'Payment not found'; end if;
  if exists(select 1 from payments where reversal_of=target) then return; end if;
  select * into b from bills where id=p.bill_id for update;
  insert into payments(bill_id,amount_paise,method,transaction_id,payer,collection_id,recorded_by,source,reversal_of,reason)
  values(b.id,-p.amount_paise,p.method,p.transaction_id,p.payer,p.collection_id,actor,'reversal',target,trim(reason));
  select coalesce(sum(amount_paise),0) into received from payments where bill_id=b.id and not is_archived;
  update bills set status=case when received=amount_paise then 'paid' else 'ready' end,paid_at=case when received=amount_paise then paid_at end,paid_by=case when received=amount_paise then paid_by end where id=b.id;
  insert into audit_events(actor_id,bill_id,action,detail) values(actor,b.id,'reverse',jsonb_build_object('target',target,'reason',reason));
 elsif action in ('collect','approve') then
  if public.current_role()<>'cashier' then raise exception 'Cashier role required'; end if;
  select * into b from bills where id=target for update;
  if b.id is null or b.amount_paise is null or b.invoice_date is null or nullif(trim(b.invoice_reference),'') is null
   or not exists(select 1 from uploads where id=b.upload_id and confirmed_at is not null)
   or (select branch_id from profiles where id=b.uploaded_by) is distinct from public.current_branch_id()
   then raise exception 'Readable submitted invoice required'; end if;
  if exists(select 1 from bill_groups g where g.id=b.group_id and g.status<>'complete') then
   raise exception 'Other departments still need to upload this customer''s linked bills before payment can be collected' using errcode='55000';
  end if;
  if action='collect' then
   if b.settlement_id is not null then raise exception 'Use the settlement collection form'; end if;
   received:=bill_payer_balance(b.id,'customer');
   if received=0 and b.approval_status='approved' then return; end if;
   if b.amount_paise=0 then update bills set approval_status='approved',approved_by=actor,approved_at=now(),status='paid',paid_by=actor,paid_at=now() where id=b.id; return; end if;
   perform app_settle_bills(actor,gen_random_uuid(),jsonb_build_object('action','collect_batch','entries',jsonb_build_array(jsonb_build_object('billId',target,'amountPaise',received)),'payer','customer','method',payment_method,'transactionId',transaction_id));
  else update bills set approval_status='approved',approved_at=coalesce(approved_at,now()),approved_by=coalesce(approved_by,actor) where id=b.id; end if;
 else raise exception 'Unknown operation'; end if;
end $$;

create or replace function public.app_settle_bills_before_tl(staff uuid, request_id uuid, payload jsonb)
returns void language plpgsql security definer set search_path = 'public' as $$
declare op text:=payload->>'action'; e jsonb; b bills; first_bill bills; s settlement_cases; prior desk_operations;
 amount bigint; share bigint; due bigint; received bigint; ids uuid[]; form_details jsonb:=coalesce(payload->'details','{}');
 method text:=coalesce(payload->>'method',''); reference text:=nullif(trim(payload->>'transactionId'),''); who text:=payload->>'payer';
begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('cashier','super_admin') then raise exception 'Cashier access required'; end if;
 if request_id is null then raise exception 'Collection reference required'; end if;
 select * into prior from desk_operations where id=request_id;
 if found then
  if prior.staff_id<>staff or prior.payload<>payload then raise exception 'Collection reference already used'; end if;
  return;
 end if;
 if op is null or op not in ('collect_batch','arrange','update_settlement','revoke_settlement') then raise exception 'Unknown settlement operation'; end if;
 if jsonb_typeof(form_details)<>'object' or length(form_details::text)>12000 then raise exception 'Invalid form form_details'; end if;
 if op in ('update_settlement','revoke_settlement') then
  select * into s from settlement_cases where id=(payload->>'settlementId')::uuid for update;
  if s.id is null then raise exception 'Settlement not found'; end if;
  if public.current_role()='cashier' and exists(select 1 from bills bb join profiles pr on pr.id=bb.uploaded_by where bb.settlement_id=s.id and pr.branch_id is distinct from public.current_branch_id()) then raise exception 'Settlement not found'; end if;
  if op='revoke_settlement' then
   if public.current_role()<>'super_admin' or nullif(trim(form_details->>'remarks'),'') is null then raise exception 'Admin correction and reason required'; end if;
   update settlement_cases set revoked=true where id=s.id;
  else
   update settlement_cases set details=settlement_cases.details || (form_details - array['insurer','contactPerson','contactNumber','responsibleStaff','approvedBy','approvedOn','dueDate']) where id=s.id;
  end if;
  insert into desk_operations(id,staff_id,payload) values(request_id,staff,payload);
  insert into audit_events(actor_id,bill_id,action,detail)
   select staff,id,op,jsonb_build_object('requestId',request_id,'settlementId',s.id,'before',s.details,'changes',form_details) from bills where settlement_id=s.id;
  return;
 end if;
 if public.current_role()<>'cashier' then raise exception 'Cashier role required'; end if;
 if who is null or who not in ('customer','insurer') then raise exception 'Select payer'; end if;
 if jsonb_typeof(payload->'entries') is distinct from 'array' or jsonb_array_length(payload->'entries') not between 1 and 100 then raise exception 'Select between 1 and 100 bills'; end if;
 select array_agg((value->>'billId')::uuid) into ids from jsonb_array_elements(payload->'entries');
 if cardinality(ids)<>(select count(distinct id) from unnest(ids) id) then raise exception 'Duplicate bill allocation'; end if;
 if exists(select 1 from bills bb join profiles pr on pr.id=bb.uploaded_by where bb.id=any(ids) and pr.branch_id is distinct from public.current_branch_id()) then raise exception 'Bill not found'; end if;
 select * into first_bill from bills where id=ids[1];
 if first_bill.id is null then raise exception 'Bill not found'; end if;
 if exists(select 1 from jsonb_array_elements(payload->'entries') value where (value->>'amountPaise')::numeric>0) then
  if not (method in ('Cash','GPay','Cheque','Demand Draft') or (left(method,7)='Other: ' and length(trim(substring(method from 8))) between 1 and 100)) then raise exception 'Choose payment method'; end if;
  if method in ('GPay','Cheque','Demand Draft') and reference is null then raise exception 'Payment reference required'; end if;
  if length(reference)>100 then raise exception 'Payment reference too long'; end if;
 else
  if op='collect_batch' then raise exception 'Enter an amount to collect'; end if;
 end if;
 if method not in ('GPay','Cheque','Demand Draft') then reference:=null; end if;
 insert into desk_operations(id,staff_id,payload) values(request_id,staff,payload);
 if op='arrange' then
  if who<>'customer' then raise exception 'Initial collection must be from customer'; end if;
  if payload->>'kind'='insurance' then
   if nullif(trim(form_details->>'insurer'),'') is null then raise exception 'Insurer name required'; end if;
  elsif payload->>'kind'='credit' then
   if nullif(trim(form_details->>'approvedBy'),'') is null or nullif(form_details->>'approvedOn','') is null or nullif(form_details->>'dueDate','') is null
    or (form_details->>'dueDate')::date<(form_details->>'approvedOn')::date then raise exception 'Outside approver, approval date and valid due date required'; end if;
  else raise exception 'Select insurance or credit'; end if;
  insert into settlement_cases(id,kind,details,recorded_by) values(request_id,payload->>'kind',form_details,staff) returning * into s;
 end if;
 for e in select value from jsonb_array_elements(payload->'entries') loop
  select * into b from bills where id=(e->>'billId')::uuid for update;
  if b.id is null or b.amount_paise is null or b.invoice_date is null or nullif(trim(b.invoice_reference),'') is null
   or not exists(select 1 from uploads where id=b.upload_id and confirmed_at is not null) then raise exception 'Readable submitted invoice required'; end if;
  if exists(select 1 from bill_groups g where g.id=b.group_id and g.status<>'complete') then
   raise exception 'Other departments still need to upload this customer''s linked bills before payment can be collected' using errcode='55000';
  end if;
  if b.customer_id is distinct from first_bill.customer_id or (b.id<>first_bill.id and b.customer_id is null) then raise exception 'Select bills for one customer'; end if;
  if op='arrange' and b.id<>first_bill.id and (gate_vehicle(first_bill.vehicle_no_display)='' or gate_vehicle(b.vehicle_no_display)<>gate_vehicle(first_bill.vehicle_no_display)) then raise exception 'Select bills for one customer and vehicle'; end if;
  if jsonb_typeof(e->'amountPaise') is distinct from 'number' or (e->>'amountPaise')::numeric<>trunc((e->>'amountPaise')::numeric) then raise exception 'Invalid amount'; end if;
  amount:=(e->>'amountPaise')::bigint;
  if amount<0 or amount>100000000000 then raise exception 'Invalid amount'; end if;
  if op='arrange' then
   if exists(select 1 from settlement_cases where id=b.settlement_id and not revoked) then raise exception 'Correct the existing arrangement before replacing it'; end if;
   if s.kind='insurance' then
    if jsonb_typeof(e->'customerSharePaise') is distinct from 'number' or (e->>'customerSharePaise')::numeric<>trunc((e->>'customerSharePaise')::numeric) then raise exception 'Customer share required'; end if;
    share:=(e->>'customerSharePaise')::bigint;
    if share<0 or share>b.amount_paise
     or share<(select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and payer='customer' and not is_archived)+amount
     or b.amount_paise-share<(select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and payer='insurer' and not is_archived) then raise exception 'Customer share must cover collections and fit the invoice total'; end if;
   else
    if (select coalesce(sum(amount_paise),0) from payments where bill_id=b.id and payer='insurer' and not is_archived)<>0 then raise exception 'Reverse insurer payments before changing to credit'; end if;
    share:=null;
   end if;
   select coalesce(sum(amount_paise),0) into received from payments where bill_id=b.id and not is_archived;
   if b.amount_paise-received-amount<0 then raise exception 'Collection exceeds the outstanding balance'; end if;
   update bills set settlement_id=s.id,customer_share_paise=share,credit_limit_paise=case when s.kind='credit' then b.amount_paise-received-amount end where id=b.id;
  end if;
  due:=bill_payer_balance(b.id,who);
  if amount>due then raise exception 'Collection exceeds the outstanding balance'; end if;
  if op='collect_batch' and b.settlement_id is null and amount<>due then raise exception 'Use a credit form for part payment'; end if;
  update bills set approval_status='approved',approved_by=coalesce(approved_by,staff),approved_at=coalesce(approved_at,clock_timestamp()) where id=b.id;
  if amount>0 then insert into payments(bill_id,amount_paise,method,transaction_id,payer,collection_id,recorded_by,source)
   values(b.id,amount,method,reference,who,request_id,staff,'cashier'); end if;
  select coalesce(sum(amount_paise),0) into received from payments where bill_id=b.id and not is_archived;
  update bills set status=case when received=amount_paise then 'paid' else 'ready' end,
   paid_at=case when received=amount_paise then clock_timestamp() end,paid_by=case when received=amount_paise then staff end where id=b.id;
  insert into audit_events(actor_id,bill_id,action,detail) values(staff,b.id,op,jsonb_build_object('requestId',request_id,'amount_paise',amount,'payer',who,'settlementId',case when op='arrange' then s.id else b.settlement_id end,'arrangement',case when op='arrange' then to_jsonb(s) end));
 end loop;
end $$;

-- desk_snapshot update #3: surface each bill's group (status/declared info)
-- so Team Leader/Cashier can see "waiting" and uploaders can act on it.
create or replace function public.desk_snapshot() returns jsonb language sql stable security definer set search_path=public as $$
 with visible as (
 select b.* from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
  join profiles up on up.id=b.uploaded_by
 where public.current_role()='super_admin'
 or (public.current_role()='accounts_head' and public.current_branch_id() is null)
 or (public.current_role() in ('service_advisor','accessories','counter_sale','service_advisor_bp')
     and (b.uploaded_by=app_actor_id()
          or b.customer_id in (select bb.customer_id from bills bb where bb.uploaded_by=app_actor_id() and bb.customer_id is not null)))
 or (public.current_role() in ('cashier','accounts_head') and u.confirmed_at is not null and case_approved(b.settlement_id) and up.branch_id is not distinct from public.current_branch_id())
 or (public.current_role()='team_leader' and u.confirmed_at is not null and (s.state is null or s.state<>'draft') and up.branch_id is not distinct from public.current_branch_id())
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
