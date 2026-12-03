-- 18-branch expansion. profiles.branch_id is nullable: every existing staff
-- account (this session's test/demo accounts) stays branchless on purpose,
-- acting as a permanent sandbox fully isolated from the real branches below --
-- `is not distinct from` treats two NULLs as equal, so branchless accounts
-- naturally only ever see other branchless data, with no special-casing.
--
-- accounts_head is read-only (never added to any write-path role check) and
-- comes in two shapes: branch_id null = sees every branch; branch_id set =
-- scoped to one branch, same as cashier/security/team_leader.
begin;

create table public.branches (
 id uuid primary key default gen_random_uuid(),
 code text not null unique check (code ~ '^[A-Z0-9]{3,10}$'),
 name text not null,
 created_at timestamptz not null default now()
);
alter table public.branches enable row level security;
revoke all on public.branches from public, anon, authenticated;
grant all on public.branches to service_role;

insert into public.branches (code, name) values
 ('TI01A','Thrissur'),
 ('TI01B','Nadathara'),
 ('TI01C','Kunnamkulam'),
 ('IR01A','Irinjalakuda'),
 ('KT01A','Kottayam'),
 ('KT01B','Pala'),
 ('TL01A','Thiruvalla'),
 ('CO01A','Nettoor'),
 ('CO01B','Kalamassery'),
 ('CO01E','Kalamassery BP'),
 ('KY01A','Kayamkulam'),
 ('MV01A','Muvattupuzha'),
 ('PH01A','Pathanamthitta'),
 ('KL01A','Kollam'),
 ('KL01B','Thazhuthala BP'),
 ('TR01A','Kazhakkoottam'),
 ('TR01B','Kochuveli BP'),
 ('TR01C','Enchakkal');

alter table public.profiles add column branch_id uuid references public.branches(id);
alter table public.profiles drop constraint profiles_role_check;
alter table public.profiles add constraint profiles_role_check
 check (role in ('cashier','service_advisor','super_admin','security','team_leader','accessories','counter_sale','accounts_head'));

-- Mirrors current_role()'s exact pattern (same session-local actor, same
-- active/must_change_password guard), so every existing security-definer
-- function can call it the same way it already calls current_role().
create function public.current_branch_id() returns uuid
language sql stable security definer set search_path = public as $$
 select branch_id from public.profiles where id = public.app_actor_id() and active and not must_change_password
$$;
revoke all on function public.current_branch_id() from public, anon, authenticated;

create function public.app_create_branch(actor uuid, code text, name text) returns branches
language plpgsql security definer set search_path = public as $$
declare a profiles; result branches; begin
 select * into a from profiles where id=actor and active and not must_change_password for update;
 if not found or a.role <> 'super_admin' then raise exception 'Super admin role required'; end if;
 if code !~ '^[A-Z0-9]{3,10}$' then raise exception 'Valid branch code required'; end if;
 if nullif(trim(name),'') is null or length(name) > 100 then raise exception 'Valid branch name required'; end if;
 insert into branches(code,name) values(code,trim(name)) returning * into result;
 insert into audit_events(actor_id,action,detail) values(actor,'create_branch',jsonb_build_object('branch_id',result.id,'code',code,'name',name));
 return result;
end $$;
revoke all on function public.app_create_branch(uuid,text,text) from public, anon, authenticated;
grant execute on function public.app_create_branch(uuid,text,text) to service_role;

-- Extend staff creation with an optional branch_id. super_admin and a global
-- accounts_head must have branch_id null; every other role requires one.
create or replace function public.app_staff_account(actor uuid, operation text, target uuid default null,
 new_hash text default null, login_id text default null, name text default null,
 role_name text default null, enabled boolean default null, branch_id uuid default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare a profiles; result uuid := target; begin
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
  values(login_id,trim(name),role_name,true,branch_id) returning id into result;
 elsif operation not in ('password','reset_staff','toggle_staff') then
  raise exception 'Unknown staff operation';
 else
  perform 1 from profiles where id=result for update;
  if not found then raise exception 'Staff account not found'; end if;
 end if;
 if operation = 'toggle_staff' then
  if enabled is null then raise exception 'Account status required'; end if;
  update profiles set active=enabled where id=result;
 else
  insert into staff_credentials(staff_id,password_hash) values(result,new_hash)
  on conflict(staff_id) do update set password_hash=excluded.password_hash;
  update profiles set must_change_password=(operation <> 'password') where id=result;
 end if;
 insert into audit_events(actor_id,action,detail)
 values(actor,operation,jsonb_build_object('target',result,'active',enabled));
 return result;
end $$;
revoke all on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean,uuid) from public, anon, authenticated;
grant execute on function public.app_staff_account(uuid,text,uuid,text,text,text,text,boolean,uuid) to service_role;

-- Per-branch advisory lock: the previous single global key serialized every
-- billing write system-wide. Keying by the acting staff's own branch (NULL
-- for branchless/legacy accounts, via a fixed sentinel) keeps each branch's
-- writes serialized against each other without blocking on unrelated branches.
create or replace function public.gate_lock() returns void language sql volatile as $$
 select pg_advisory_xact_lock(hashtextextended('gate:' || coalesce(public.current_branch_id()::text, 'branchless'), 0))
$$;

-- Customer identity must not merge across branches: the same VIN/reference/
-- vehicle+name at two different branches must produce two different customer
-- rows, so prefix the matching key with the uploading bill's branch. Matches
-- today's behaviour exactly for branchless accounts (prefix 'branchless').
create or replace function public.link_bill_customer()
returns trigger language plpgsql security definer set search_path=public as $$
declare k text; n text; v text; r text; uploader_branch text; begin
 select coalesce(branch_id::text,'branchless') into uploader_branch from profiles where id=new.uploaded_by;
 n := upper(regexp_replace(coalesce(new.customer_name,''),'[^A-Za-z0-9]','','g'));
 r := upper(regexp_replace(coalesce(new.customer_reference,''),'[^A-Za-z0-9]','','g'));
 v := upper(regexp_replace(coalesce(new.vin,''),'[^A-Za-z0-9]','','g'));
 if r <> '' then k := 'REF:' || r;
 elsif n <> '' and length(v)=17 then k := 'VIN:' || v || ':' || n;
 elsif n <> '' and regexp_replace(coalesce(new.vehicle_no_display,''),'[^A-Za-z0-9]','','g') <> '' then
   k := 'VEHICLE:' || upper(regexp_replace(new.vehicle_no_display,'[^A-Za-z0-9]','','g')) || ':' || n;
 else k := 'UNMATCHED:' || new.id::text;
 end if;
 k := uploader_branch || ':' || k;
 insert into public.customers(identity_key,external_reference,display_name)
 values(k,nullif(r,''),coalesce(nullif(new.customer_name,''),'Unidentified customer'))
 on conflict(identity_key) do update set identity_key=excluded.identity_key
 returning id into new.customer_id;
 return new;
end $$;

-- Same-day token uniqueness, now scoped per branch: a token collision only
-- matters against bills uploaded within the same branch (or, for branchless
-- accounts, other branchless bills -- unchanged from today's behaviour).
create or replace function public.app_confirm_upload(staff uuid,target uuid,tokens jsonb default '{}',contacts jsonb default '{}',require_token boolean default false)
returns uploads language plpgsql security definer set search_path=public as $$
declare result uploads; existing uploads; s settlement_cases; tb bills; eff_token text; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale') then raise exception 'Service advisor role required'; end if;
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
 result:=app_confirm_upload_before_tl(staff,target,tokens,contacts,require_token);
 for s in select distinct sc.* from settlement_cases sc join bills b on b.settlement_id=sc.id where b.upload_id=target and sc.state in ('draft','returned') loop
  if not exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then
   perform app_approval_action(staff,gen_random_uuid(),jsonb_build_object('action','submit_request','settlementId',s.id,'revision',s.revision));
  end if;
 end loop;
 return result;
end $$;

-- Central read model. Adds branch isolation to every branch-scoped role and
-- adds accounts_head (global when branch_id is null, else scoped like cashier).
create or replace function public.desk_snapshot() returns jsonb language sql stable security definer set search_path=public as $$
 with visible as (
 select b.* from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
  join profiles up on up.id=b.uploaded_by
 where public.current_role()='super_admin'
 or (public.current_role()='accounts_head' and public.current_branch_id() is null)
 or (public.current_role() in ('service_advisor','accessories','counter_sale') and b.uploaded_by=app_actor_id())
 or (public.current_role() in ('cashier','accounts_head') and u.confirmed_at is not null and case_approved(b.settlement_id) and up.branch_id is not distinct from public.current_branch_id())
 or (public.current_role()='team_leader' and u.confirmed_at is not null and (s.state is null or s.state<>'draft') and up.branch_id is not distinct from public.current_branch_id())
 ) select jsonb_build_object('as_of',now(),
 'bills',coalesce((select jsonb_agg(to_jsonb(b)||jsonb_build_object('settlement',(select to_jsonb(s) from settlement_cases s where s.id=b.settlement_id),
 'gate_completed',exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used'),
 'uploads',jsonb_build_object('original_filename',u.original_filename,'confirmed_at',u.confirmed_at,'file_hash',u.file_hash)) order by b.created_at desc) from visible b join uploads u on u.id=b.upload_id),'[]'),
 'payments',coalesce((select jsonb_agg(p order by p.occurred_at desc) from payments p where bill_id in(select id from visible)),'[]'),
 'audit',coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where public.current_role()='super_admin' or bill_id in(select id from visible)),'[]'),
 'staff',coalesce((select jsonb_agg(p) from profiles p where public.current_role()='super_admin'
  or (public.current_role()='accounts_head' and public.current_branch_id() is null)
  or (public.current_role() in ('cashier','team_leader','accounts_head') and p.branch_id is not distinct from public.current_branch_id())
  or (public.current_role() in ('service_advisor','accessories','counter_sale') and (p.id=app_actor_id() or (p.role in ('service_advisor','accessories','counter_sale','team_leader') and p.branch_id is not distinct from public.current_branch_id())))),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$$;

-- Single-bill cashier/admin action. Adds a branch check to the cashier
-- collect/approve path (reverse stays super_admin-only, i.e. global). This is
-- the inner function that desk_action (renamed here by
-- 202611280002_team_leader.sql, with a thin TL-approval-required wrapper
-- created under the original name) delegates to -- that wrapper is untouched.
create or replace function public.desk_action_before_tl(action text,target uuid,reason text default '',payment_method text default '',transaction_id text default null)
returns void language plpgsql security definer set search_path=public as $$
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
  if action='collect' then
   if b.settlement_id is not null then raise exception 'Use the settlement collection form'; end if;
   received:=bill_payer_balance(b.id,'customer');
   if received=0 and b.approval_status='approved' then return; end if;
   if b.amount_paise=0 then update bills set approval_status='approved',approved_by=actor,approved_at=now(),status='paid',paid_by=actor,paid_at=now() where id=b.id; return; end if;
   perform app_settle_bills(actor,gen_random_uuid(),jsonb_build_object('action','collect_batch','entries',jsonb_build_array(jsonb_build_object('billId',target,'amountPaise',received)),'payer','customer','method',payment_method,'transactionId',transaction_id));
  else update bills set approval_status='approved',approved_at=coalesce(approved_at,now()),approved_by=coalesce(approved_by,actor) where id=b.id; end if;
 else raise exception 'Unknown operation'; end if;
end $$;

-- Multi-bill cashier settlement collection. Adds a branch check on the
-- collected bills and on update/revoke_settlement's target settlement. This
-- is the inner function that app_settle_bills (renamed here by
-- 202611280002_team_leader.sql, with a thin TL-approval-required wrapper
-- created under the original name) delegates to -- that wrapper is untouched.
create or replace function public.app_settle_bills_before_tl(staff uuid, request_id uuid, payload jsonb) returns void
language plpgsql security definer set search_path=public as $$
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

-- Team Leader approve/return and cashier acknowledge all act on a request
-- (settlement_cases row) resolved once near the top of the function -- a
-- single branch guard placed right there covers every one of those ops.
create or replace function public.app_approval_action(staff uuid,request_id uuid,payload jsonb) returns void
language plpgsql security definer set search_path=public as $$
#variable_conflict use_column
declare op text:=payload->>'action'; actor profiles; s settlement_cases; old_s settlement_cases; b bills; first_bill bills;
 ids uuid[]; case_id uuid; entry jsonb; form jsonb:=coalesce(payload->'details','{}'); prior desk_operations; f jsonb; responsible profiles; amount numeric;
begin
 perform gate_lock(); perform app_set_actor(staff);
 select * into actor from profiles where id=staff;
 if request_id is null then raise exception 'Request reference required'; end if;
 select * into prior from desk_operations where id=request_id;
 if found then if prior.staff_id<>staff or prior.payload<>payload then raise exception 'Request reference already used'; end if; return; end if;
 if op not in ('save_request','submit_request','approve_request','return_request','acknowledge_request','add_followup','set_bill_route') or op is null then raise exception 'Unknown approval action'; end if;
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
  if actor.role not in ('service_advisor','accessories','counter_sale') or b.id is null or b.uploaded_by is distinct from staff or b.settlement_id is not null
   or exists(select 1 from uploads where id=b.upload_id and confirmed_at is not null) then raise exception 'Only your unsubmitted ordinary bill can be classified'; end if;
  update bills set payment_route='ordinary' where id=b.id;
  ids:=array[b.id];
 elsif op in ('save_request','approve_request') then
  if op='save_request' and (actor.role not in ('service_advisor','accessories','counter_sale') or (s.id is not null and (s.recorded_by is distinct from staff or s.state not in ('draft','returned') or s.revoked))) then raise exception 'Advisor draft required'; end if;
  if op='approve_request' and (actor.role<>'team_leader' or s.id is null or s.state<>'pending' or s.revoked) then raise exception 'Pending request and Team Leader required'; end if;
  if payload->>'kind' not in ('insurance','credit') or payload->>'kind' is null then raise exception 'Select insurance or credit'; end if;
  if jsonb_typeof(payload->'entries') is distinct from 'array' or jsonb_array_length(payload->'entries') not between 1 and 100 then raise exception 'Select between 1 and 100 bills'; end if;
  select array_agg((value->>'billId')::uuid) into ids from jsonb_array_elements(payload->'entries');
  if cardinality(ids)<>(select count(distinct id) from unnest(ids) id) then raise exception 'Duplicate bill'; end if;
  if s.id is not null and (s.kind<>payload->>'kind' or cardinality(ids)<>(select count(*) from bills where settlement_id=s.id) or exists(select 1 from bills where settlement_id=s.id and not(id=any(ids)))) then raise exception 'Request bill selection is locked'; end if;
  select * into first_bill from bills where id=ids[1];
  for entry in select value from jsonb_array_elements(payload->'entries') loop
   select * into b from bills where id=(entry->>'billId')::uuid for update;
   if b.id is null or (op='save_request' and b.uploaded_by is distinct from staff) or b.amount_paise is null
    or exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used')
    then raise exception 'Select your readable available invoices'; end if;
   if b.customer_id is distinct from first_bill.customer_id or (b.id<>first_bill.id and (b.customer_id is null or gate_vehicle(first_bill.vehicle_no_display)='' or gate_vehicle(b.vehicle_no_display)<>gate_vehicle(first_bill.vehicle_no_display))) then raise exception 'Select one customer and vehicle'; end if;
   if b.settlement_id is not null and b.settlement_id is distinct from s.id and exists(select 1 from settlement_cases where id=b.settlement_id and not revoked) then raise exception 'Correct the existing request first'; end if;
   if s.id is null and b.settlement_id is null and exists(select 1 from payments where bill_id=b.id and not is_archived) then raise exception 'Correct existing collections before starting a request'; end if;
   if jsonb_typeof(entry->case when payload->>'kind'='insurance' then 'insurerPaise' else 'creditPaise' end) is distinct from 'number' then raise exception 'Requested amount required'; end if;
   amount:=(entry->>case when payload->>'kind'='insurance' then 'insurerPaise' else 'creditPaise' end)::numeric;
   if amount<>trunc(amount) or amount<0 or amount>b.amount_paise then raise exception 'Invalid requested amount'; end if;
  end loop;
  select * into responsible from profiles where id=(form->>'responsibleStaffId')::uuid and role in ('service_advisor','accessories','counter_sale') and active and branch_id is not distinct from actor.branch_id;
  if responsible.id is null then raise exception 'Choose an active responsible advisor'; end if;
  -- Approval identity is exclusively server-derived; clients cannot submit signature fields.
  form:=jsonb_build_object('insurer',form->>'insurer','contactPerson',form->>'contactPerson','contactNumber',form->>'contactNumber',
   'responsibleStaffId',responsible.id,'responsibleStaff',responsible.full_name,'dueDate',form->>'dueDate','remarks',form->>'remarks');
  if s.id is null then
   insert into settlement_cases(id,kind,details,recorded_by,advisor_name,state,proposal)
    values(request_id,payload->>'kind',form,staff,actor.full_name,'draft',payload->'entries') returning * into s;
   update bills set settlement_id=s.id,payment_route=s.kind where id=any(ids);
  else
   update settlement_cases set details=form,proposal=payload->'entries',revision=revision+1,state=case when op='save_request' then 'draft' else state end where id=s.id returning * into s;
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
   if actor.role not in ('service_advisor','accessories','counter_sale') or s.recorded_by is distinct from staff or s.state not in ('draft','returned') or s.revoked then raise exception 'Advisor draft required'; end if;
   if exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then raise exception 'Submit all uploads first'; end if;
   perform validate_approval(s.id);
   update settlement_cases set state='pending',submitted_snapshot=jsonb_build_object('details',details,'entries',proposal),revision=revision+1 where id=s.id;
  elsif op='return_request' then
   if actor.role<>'team_leader' or s.state<>'pending' or s.revoked then raise exception 'Pending request and Team Leader required'; end if;
   if nullif(trim(payload->>'reason'),'') is null then raise exception 'Return reason required'; end if;
   update settlement_cases set state='returned',return_reason=payload->>'reason',revision=revision+1 where id=s.id;
  elsif op='acknowledge_request' then
   if actor.role<>'cashier' or not case_approved(s.id) then raise exception 'TL approval and cashier required'; end if;
   update settlement_cases set acknowledged_at=coalesce(acknowledged_at,clock_timestamp()),revision=revision+1 where id=s.id;
   update bills set approval_status='approved',approved_by=coalesce(approved_by,staff),approved_at=coalesce(approved_at,clock_timestamp()) where settlement_id=s.id;
  elsif op='add_followup' then
   if actor.role<>'team_leader' or not case_approved(s.id) then raise exception 'Approved case and Team Leader required'; end if;
   f:=payload->'followup';
   if jsonb_typeof(f) is distinct from 'object' or length(f::text)>4000 or nullif(trim(f->>'contact'),'') is null or nullif(trim(f->>'note'),'') is null then raise exception 'Contact and follow-up note required'; end if;
   if nullif(f->>'nextDate','') is not null then perform (f->>'nextDate')::date; end if;
   if nullif(f->>'promisedDate','') is not null then perform (f->>'promisedDate')::date; end if;
   f:=jsonb_build_object('contact',f->>'contact','note',f->>'note','nextDate',f->>'nextDate','promisedDate',f->>'promisedDate','actorName',actor.full_name,'createdAt',clock_timestamp(),'id',request_id);
   update settlement_cases set followups=followups || jsonb_build_array(f),revision=revision+1 where id=s.id;
  end if;
 end if;
 insert into desk_operations(id,staff_id,payload) values(request_id,staff,payload);
 insert into audit_events(actor_id,bill_id,action,detail) select staff,id,op,jsonb_build_object('requestId',request_id,'before',to_jsonb(old_s),'request',payload,'after',(select to_jsonb(sc) from settlement_cases sc where sc.id=s.id)) from unnest(ids) id;
end $$;

-- Gate pass issuance: verify the target bill belongs to the issuing cashier's
-- own branch before anything else (previously unchecked). This is the inner
-- function that app_issue_gate_pass (added by 202611200002_gate_pass_documents.sql
-- to layer on job-details handling) delegates to -- that wrapper is untouched.
create or replace function public.app_issue_gate_pass_before_documents(staff uuid, target uuid, phone text, pass_id uuid, pass_hash text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare b bills; p gate_passes; registration text; ids uuid[]; blocked jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role()<>'cashier' then raise exception 'Cashier role required' using errcode='42501'; end if;
 if phone is null or phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Valid customer WhatsApp number required'; end if;
 select * into b from bills where id=target;
 registration:=gate_vehicle(b.vehicle_no_display);
 if b.id is null or registration='' or nullif(trim(b.customer_name),'') is null
 or not exists(select 1 from customers where id=b.customer_id and identity_key not like '%:UNMATCHED:%')
 or not exists(select 1 from uploads where id=b.upload_id and confirmed_at is not null)
 or (select branch_id from profiles where id=b.uploaded_by) is distinct from public.current_branch_id()
 then raise exception 'Identified customer, vehicle registration and submitted bill required'; end if;
 if exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=target and gp.status='used')
 then return jsonb_build_object('error','This bill already covered a completed exit. Select newly submitted bills for a later visit.'); end if;
 select jsonb_agg(jsonb_build_object('id',g.id,'reference',g.reference)) into blocked from gate_bills(b.customer_id,registration) g where not g.cleared;
 if blocked is not null then return jsonb_build_object('error','Payment not cleared. Settle or correct these bills first.','blockers',blocked); end if;
 select array_agg(g.id order by g.id) into ids from gate_bills(b.customer_id,registration) g where not g.completed;
 if coalesce(cardinality(ids),0)=0 then return jsonb_build_object('error','New submitted bills are required for another exit.'); end if;
 select * into p from gate_passes where customer_id=b.customer_id and vehicle=registration and status='active';
 if p.id is not null and p.expires_at>clock_timestamp()
 and ids=(select array_agg(bill_id order by bill_id) from gate_pass_bills where gate_pass_bills.pass_id=p.id) then
 update gate_passes set recipient=phone where id=p.id;
 else
 update gate_passes set status='revoked' where customer_id=b.customer_id and vehicle=registration and status='active';
 insert into gate_passes(id,code_hash,customer_id,customer_name,vehicle,issuer_id,issuer_name,recipient)
 select pass_id,pass_hash,b.customer_id,b.customer_name,registration,staff,full_name,phone from profiles where id=staff returning * into p;
 insert into gate_pass_bills(pass_id,bill_id) select p.id,unnest(ids);
 end if;
 insert into audit_events(actor_id,bill_id,action,detail) values(staff,target,'gate_pass_prepared',jsonb_build_object('pass_id',p.id));
 return gate_result(p);
end $$;

-- Gate pass scanning: verify the scanning guard's branch matches the issuing
-- cashier's branch (gate_passes.issuer_id already records who issued it).
create or replace function public.app_check_gate_pass(staff uuid, pass_hash text, confirm_exit boolean default false) returns jsonb
language plpgsql security definer set search_path=public as $$ declare p gate_passes; result jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role()<>'security' then raise exception 'Security role required' using errcode='42501'; end if;
 select * into p from gate_passes where code_hash=pass_hash for update;
 if p.id is not null and (select branch_id from profiles where id=p.issuer_id) is distinct from public.current_branch_id() then
  return jsonb_build_object('status','Invalid');
 end if;
 result:=gate_result(p);
 if confirm_exit and result->>'status'='Valid' then
 update gate_passes set status='used',exit_at=clock_timestamp(),guard_id=staff,
 guard_name=(select full_name from profiles where id=staff) where id=p.id returning * into p;
 insert into audit_events(actor_id,action,detail) values(staff,'gate_exit_confirmed',jsonb_build_object('pass_id',p.id,'vehicle',p.vehicle));
 -- Best-effort link: close the matching open Service entry for this plate,
 -- if one was logged in the same branch. Harmless no-op otherwise.
 update gate_entries set exited_at=clock_timestamp(),exited_by=staff,
  exited_by_name=(select full_name from profiles where id=staff),gate_pass_id=p.id
  where id=(select ge.id from gate_entries ge join profiles lp on lp.id=ge.logged_by
   where ge.vehicle=p.vehicle and ge.purpose='service' and ge.exited_at is null
   and lp.branch_id is not distinct from public.current_branch_id() order by ge.entered_at desc limit 1);
 result:=gate_result(p) || jsonb_build_object('confirmed',true);
 end if;
 return result;
end $$;

-- Vehicle entry tracking: store branch_id directly (unlike other tables) so
-- the open-entries list in app/api/gate-entries/route.ts, which queries the
-- table directly rather than through an RPC, can filter by a simple column.
alter table public.gate_entries add column branch_id uuid references public.branches(id);

create or replace function public.app_log_vehicle_entry(staff uuid, vehicle text, purpose text) returns public.gate_entries
language plpgsql security definer set search_path = public as $$
declare v text; result gate_entries; begin
 perform app_set_actor(staff);
 if public.current_role() <> 'security' then raise exception 'Security role required' using errcode = '42501'; end if;
 v := gate_vehicle(vehicle);
 if v = '' or length(v) > 15 then raise exception 'Valid vehicle registration required' using errcode = '22023'; end if;
 if purpose not in ('sales','service','others') then raise exception 'Choose sales, service or others' using errcode = '22023'; end if;
 insert into gate_entries(id, vehicle, purpose, logged_by, logged_by_name, branch_id)
  values (gen_random_uuid(), v, purpose, staff, (select full_name from profiles where id = staff), public.current_branch_id())
  returning * into result;
 insert into audit_events(actor_id, action, detail)
  values (staff, 'vehicle_entered', jsonb_build_object('entry_id', result.id, 'vehicle', v, 'purpose', purpose));
 return result;
end $$;

create or replace function public.app_log_vehicle_exit(staff uuid, entry_id uuid) returns public.gate_entries
language plpgsql security definer set search_path = public as $$
declare result gate_entries; begin
 perform app_set_actor(staff);
 if public.current_role() <> 'security' then raise exception 'Security role required' using errcode = '42501'; end if;
 select * into result from gate_entries where id = entry_id and branch_id is not distinct from public.current_branch_id() for update;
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

notify pgrst, 'reload schema';
commit;
