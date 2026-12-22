begin;

-- Cancelling a bill now takes it out of everything that is still live (gate passes,
-- collections, requests, group counts), and each department has its own canceller:
--   service advisor, counter sale     the branch's approving Team Leader
--   BP, customer only has BP bills    the BP Team Leader (approving Team Leader if the branch has none)
--   BP alongside other departments    the approving Team Leader
--   accessories                       one assigned accessories person per branch
-- Functions below are full replacements of the live definitions, not wrappers.

-- 1. Columns ---------------------------------------------------------------------------
alter table public.profiles add column can_cancel_accessories boolean not null default false;
create unique index one_accessories_canceller on public.profiles (branch_id) where can_cancel_accessories;

-- The power belongs to an active accessories account; it does not survive a role change or a disabled login.
create function public.clear_accessories_canceller() returns trigger language plpgsql set search_path = public as $$ begin
 if new.role <> 'accessories' or not new.active or new.branch_id is null or new.branch_id is distinct from old.branch_id then new.can_cancel_accessories := false; end if;
 return new;
end $$;
create trigger profile_accessories_canceller before update of role, active, branch_id on public.profiles
 for each row when (old.can_cancel_accessories) execute function public.clear_accessories_canceller();

alter table public.bills add column replaces_bill_id uuid references public.bills(id) on delete set null;
create index bills_replaces_bill_id on public.bills (replaces_bill_id) where replaces_bill_id is not null;

-- cancelled_by is cleared when that staff account is deleted, which the old check refused.
alter table public.bills drop constraint bills_cancellation_check;
alter table public.bills add constraint bills_cancellation_check check (
 (cancelled_at is null) = (cancellation_reason is null) and (cancelled_by is null or cancelled_at is not null)
);

-- A cancelled bill must not hold on to its invoice number.
drop index public.approved_invoice_unique;
create unique index approved_invoice_unique on public.bills (upper(trim(invoice_reference))) where approval_status = 'approved' and cancelled_at is null;

-- 2. Who cancels what ------------------------------------------------------------------
create function public.bill_cancel_by(target uuid) returns text
language sql stable security definer set search_path = public as $$
 select case
  when up.role in ('service_advisor','counter_sale') then 'team_leader'
  when up.role = 'accessories' then 'accessories'
  when up.role = 'service_advisor_bp' then case
   when exists(select 1 from profiles bp where bp.role = 'bp_team_leader' and bp.active and bp.branch_id = up.branch_id)
    and not exists(
     select 1 from bills o join uploads ou on ou.id = o.upload_id join profiles op on op.id = o.uploaded_by
     where o.customer_id = b.customer_id and o.id <> b.id and op.role <> 'service_advisor_bp'
      and gate_vehicle(o.vehicle_no_display) = gate_vehicle(b.vehicle_no_display)
      and ou.confirmed_at is not null and o.cancelled_at is null
      and not exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = o.id and gp.status = 'used'))
   then 'bp_team_leader' else 'team_leader' end
 end
 from bills b join profiles up on up.id = b.uploaded_by where b.id = target
$$;

create function public.require_bill_canceller(staff uuid, target uuid) returns void
language plpgsql security definer set search_path = public as $$
declare a profiles; owner_role text; begin
 select * into a from profiles where id = staff;
 if not (a.role = 'bp_team_leader' or (a.role = 'team_leader' and a.can_approve) or (a.role = 'accessories' and a.can_cancel_accessories))
 then raise exception 'You are not authorised to cancel bills' using errcode = '42501'; end if;
 if not exists(select 1 from bills b join uploads u on u.id = b.upload_id join profiles up on up.id = b.uploaded_by
  where b.id = target and u.confirmed_at is not null and up.branch_id is not distinct from a.branch_id)
 then raise exception 'Submitted bill not found in your branch' using errcode = 'P0002'; end if;
 owner_role := bill_cancel_by(target);
 if owner_role is distinct from a.role then
  raise exception '%', case owner_role
   when 'bp_team_leader' then 'This customer only has BP bills, so the BP Team Leader cancels this one'
   when 'accessories' then 'Only the accessories person assigned to cancel bills in this branch can cancel this one'
   when 'team_leader' then 'Only the approving Team Leader can cancel this bill'
   else 'This bill cannot be cancelled' end using errcode = '42501';
 end if;
end $$;

create or replace function public.app_cancel_bill(staff uuid, target uuid, reason text) returns bills
language plpgsql security definer set search_path = public as $$
declare b bills; s settlement_cases; begin
 perform app_set_actor(staff); perform gate_lock();
 perform require_bill_canceller(staff, target);
 if nullif(trim(reason), '') is null or length(reason) > 500 then raise exception 'Say why this bill is being cancelled, in up to 500 characters'; end if;
 select * into b from bills where id = target for update;
 if b.cancelled_at is not null then raise exception 'This bill is already cancelled'; end if;
 if exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = target and gp.status = 'used')
 then raise exception 'The vehicle has already left on this bill, so it cannot be cancelled'; end if;
 if b.status = 'paid' or exists(select 1 from payments p where p.bill_id = target and not p.is_archived group by p.payer having sum(p.amount_paise) <> 0)
 then raise exception 'Money has been collected on this bill. The administrator must reverse the collection before it can be cancelled'; end if;
 if b.settlement_id is not null then
  select * into s from settlement_cases where id = b.settlement_id for update;
  if not s.revoked then
   if (select count(*) from bills where settlement_id = s.id) > 1 then
    raise exception '%', case when s.state in ('approved','legacy_approved')
     then 'This bill shares an approved request with other bills. The administrator must revoke that approval first'
     else 'This bill shares a request with other bills. The Team Leader rejects the request, then the advisor removes this bill from it' end;
   end if;
   update settlement_cases set revoked = true, state = 'revoked', revision = revision + 1 where id = s.id;
  end if;
 end if;
 -- A pass already handed out lists this bill; the customer needs a new one.
 update gate_passes set status = 'revoked' where status = 'active' and id in (select pass_id from gate_pass_bills where bill_id = target);
 update bills set cancelled_at = clock_timestamp(), cancelled_by = staff, cancellation_reason = trim(reason) where id = target returning * into b;
 insert into audit_events(actor_id, bill_id, action, detail) values(staff, target, 'bill_cancelled', jsonb_build_object('reason', b.cancellation_reason,
  'replacedBy', (select r.id from bills r where r.replaces_bill_id = target and r.cancelled_at is null order by r.created_at desc limit 1)));
 return b;
end $$;

-- 3. Replacements ----------------------------------------------------------------------
-- Live bills a new upload may be replacing: same customer, vehicle and amount, nothing collected.
create function public.replacement_matches(target uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
 select o.id from bills t join bills o on o.customer_id = t.customer_id and o.amount_paise = t.amount_paise
  and gate_vehicle(o.vehicle_no_display) = gate_vehicle(t.vehicle_no_display) and o.upload_id <> t.upload_id
 join uploads ou on ou.id = o.upload_id
 where t.id = target and t.amount_paise > 0 and ou.confirmed_at is not null and o.cancelled_at is null and o.status <> 'paid'
  and not exists(select 1 from payments p where p.bill_id = o.id and not p.is_archived group by p.payer having sum(p.amount_paise) <> 0)
  and not exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = o.id and gp.status = 'used')
  and not exists(select 1 from bills r where r.replaces_bill_id = o.id and r.id <> t.id and r.cancelled_at is null)
$$;

-- The canceller decides the older bill is genuine after all: both stay live.
create function public.app_keep_bill(staff uuid, target uuid) returns void
language plpgsql security definer set search_path = public as $$
declare replacement bills; begin
 perform app_set_actor(staff); perform gate_lock();
 perform require_bill_canceller(staff, target);
 if not exists(select 1 from bills where replaces_bill_id = target and cancelled_at is null) then raise exception 'No cancellation request is waiting on this bill'; end if;
 for replacement in update bills set replaces_bill_id = null where replaces_bill_id = target and cancelled_at is null returning * loop
  insert into audit_events(actor_id, bill_id, action, detail) values
   (staff, target, 'cancellation_declined', jsonb_build_object('reason', 'Both bills kept')),
   (staff, replacement.id, 'cancellation_declined', jsonb_build_object('reason', 'Both bills kept'));
  if replacement.group_id is not null then perform app_bill_group_check_complete(replacement.group_id); end if;
 end loop;
end $$;

create function public.app_set_accessories_canceller(actor uuid, target uuid, enabled boolean) returns void
language plpgsql security definer set search_path = public as $$
declare p profiles; holder text; begin
 perform app_set_actor(actor);
 if public.current_role() <> 'super_admin' then raise exception 'Super admin role required' using errcode = '42501'; end if;
 if enabled is null then raise exception 'Choose whether this person can cancel accessories bills'; end if;
 select * into p from profiles where id = target for update;
 if p.id is null then raise exception 'Staff account not found'; end if;
 if enabled then
  if p.role <> 'accessories' or not p.active or p.branch_id is null then raise exception 'Choose an active accessories account that belongs to a branch'; end if;
  select full_name into holder from profiles where branch_id = p.branch_id and can_cancel_accessories and id <> target;
  if holder is not null then raise exception '% already cancels accessories bills for this branch. Turn that off first.', holder; end if;
 end if;
 update profiles set can_cancel_accessories = enabled where id = target;
 insert into audit_events(actor_id, action, detail) values(actor, 'accessories_canceller_changed', jsonb_build_object('target', target, 'enabled', enabled));
end $$;

-- 4. Cancelled bills are inactive everywhere ----------------------------------------------
CREATE OR REPLACE FUNCTION public.gate_bills_before_tl(customer uuid, registration text)
 RETURNS TABLE(id uuid, reference text, cleared boolean, completed boolean)
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
 select b.id,coalesce(nullif(b.invoice_reference,''),b.id::text),
 case when b.amount_paise is null and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%') and b.amount_evidence like 'No monetary total stated;%' then true
 else coalesce(b.amount_paise is not null and b.approval_status='approved' and
 (bill_payer_balance(b.id,'customer')+bill_payer_balance(b.id,'insurer')=0 or
 (not s.revoked and ((s.kind='insurance' and bill_payer_balance(b.id,'customer')=0) or
 (s.kind='credit' and bill_payer_balance(b.id,'customer')<=b.credit_limit_paise)))),false) end,
 exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used')
 from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
 where b.customer_id=customer and gate_vehicle(b.vehicle_no_display)=registration and u.confirmed_at is not null and b.cancelled_at is null
$function$;

CREATE OR REPLACE FUNCTION public.app_issue_gate_pass_before_documents(staff uuid, target uuid, phone text, pass_id uuid, pass_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare b bills; p gate_passes; registration text; ids uuid[]; blocked jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() <> 'cashier' then raise exception 'Cashier role required' using errcode = '42501'; end if;
 if phone is null or phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Valid customer WhatsApp number required'; end if;
 select * into b from bills where id = target;
 registration := gate_vehicle(b.vehicle_no_display);
 if b.id is null or (registration = '' and (select role from profiles where id = b.uploaded_by) <> 'counter_sale') or nullif(trim(b.customer_name), '') is null
 or not exists(select 1 from customers where id = b.customer_id and identity_key not like '%:UNMATCHED:%')
 or not exists(select 1 from uploads where id = b.upload_id and confirmed_at is not null)
 or (select branch_id from profiles where id = b.uploaded_by) is distinct from public.current_branch_id()
 then raise exception 'Identified customer, vehicle registration and submitted bill required'; end if;
 if b.cancelled_at is not null then return jsonb_build_object('error', 'This bill was cancelled. Issue the gate pass from the bill that replaced it.'); end if;
 if exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = target and gp.status = 'used')
 then return jsonb_build_object('error', 'This bill already covered a completed exit. Select newly submitted bills for a later visit.'); end if;
 select jsonb_agg(jsonb_build_object('id', g.id, 'reference', g.reference)) into blocked from gate_bills(b.customer_id, registration) g where not g.cleared;
 if blocked is not null then return jsonb_build_object('error', 'Payment not cleared. Settle or correct these bills first.', 'blockers', blocked); end if;
 select array_agg(g.id order by g.id) into ids from gate_bills(b.customer_id, registration) g where not g.completed;
 if coalesce(cardinality(ids), 0) = 0 then return jsonb_build_object('error', 'New submitted bills are required for another exit.'); end if;
 select * into p from gate_passes where customer_id = b.customer_id and vehicle = registration and status = 'active';
 if p.id is not null
 and ids = (select array_agg(bill_id order by bill_id) from gate_pass_bills where gate_pass_bills.pass_id = p.id) then
 update gate_passes set recipient = phone where id = p.id;
 else
 update gate_passes set status = 'revoked' where customer_id = b.customer_id and vehicle = registration and status = 'active';
 insert into gate_passes(id, code_hash, customer_id, customer_name, vehicle, vin, customer_reference, issuer_id, issuer_name, recipient)
 select pass_id, pass_hash, b.customer_id, b.customer_name, registration, b.vin, coalesce(b.customer_reference, ''), staff, full_name, phone from profiles where id = staff returning * into p;
 insert into gate_pass_bills(pass_id, bill_id) select p.id, unnest(ids);
 end if;
 insert into audit_events(actor_id, bill_id, action, detail) values(staff, target, 'gate_pass_prepared', jsonb_build_object('pass_id', p.id));
 return gate_result(p);
end $function$;

CREATE OR REPLACE FUNCTION public.app_settle_bills(staff uuid, request_id uuid, payload jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare e jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if payload->>'action' in ('arrange','update_settlement') then raise exception 'Refresh the workspace: advisors prepare requests and the TL approves them'; end if;
 if payload->>'action'='collect_batch' then
  for e in select value from jsonb_array_elements(payload->'entries') loop
   if exists(select 1 from bills where id=(e->>'billId')::uuid and cancelled_at is not null) then raise exception 'This bill was cancelled. Collect on the bill that replaced it.'; end if;
   if exists(select 1 from bills where id=(e->>'billId')::uuid and not case_approved(settlement_id)) then raise exception 'TL approval required'; end if;
  end loop;
 end if;
 perform app_settle_bills_before_tl(staff,request_id,payload);
 if payload->>'action'='revoke_settlement' then update settlement_cases set state='revoked',revision=revision+1 where id=(payload->>'settlementId')::uuid; end if;
end $function$;

CREATE OR REPLACE FUNCTION public.desk_action(action text, target uuid, reason text DEFAULT ''::text, payment_method text DEFAULT ''::text, transaction_id text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$ begin
 perform gate_lock();
 if action in ('approve','collect') and exists(select 1 from bills where id=target and cancelled_at is not null) then raise exception 'This bill was cancelled. Collect on the bill that replaced it.'; end if;
 if action in ('approve','collect') and exists(select 1 from bills where id=target and not case_approved(settlement_id)) then raise exception 'TL approval required'; end if;
 perform desk_action_before_tl(action,target,reason,payment_method,transaction_id);
end $function$;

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
 if not exists(select 1 from profiles where id=(s.details->>'responsibleStaffId')::uuid and role in ('service_advisor','accessories','counter_sale','service_advisor_bp') and active) then raise exception 'Choose an active responsible advisor'; end if;
 if s.kind='credit' and nullif(trim(s.details->>'remarks'),'') is null then raise exception 'Credit reason required'; end if;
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

CREATE OR REPLACE FUNCTION public.app_bill_group_check_complete(target_group uuid)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare g bill_groups; n integer; begin
 select * into g from bill_groups where id = target_group for update;
 if g.id is null or g.status <> 'waiting' then return; end if;
 -- A cancelled bill, or one its uploader has already replaced, is not one of the invoices we are waiting for.
 select count(*) into n from bills where group_id = g.id and cancelled_at is null
  and not exists(select 1 from bills r where r.replaces_bill_id = bills.id and r.cancelled_at is null);
 if n >= g.declared_total then
  update bill_groups set status = 'complete', completed_at = now() where id = g.id;
  insert into audit_events(actor_id,action,detail) values(null,'bill_group_complete',jsonb_build_object('groupId',g.id,'bills',n));
 end if;
end $function$;

CREATE OR REPLACE FUNCTION public.app_confirm_upload_before_duplicate_check(staff uuid, target uuid, tokens jsonb DEFAULT '{}'::jsonb, contacts jsonb DEFAULT '{}'::jsonb, require_token boolean DEFAULT false, declarations jsonb DEFAULT '{}'::jsonb)
 RETURNS uploads
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
   where other.id<>tb.id and other.cancelled_at is null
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
end $function$;

-- One function, not an overload: PostgREST cannot choose between two that both fit the old call.
drop function public.app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean,jsonb);
CREATE OR REPLACE FUNCTION public.app_confirm_upload(staff uuid, target uuid, tokens jsonb DEFAULT '{}'::jsonb, contacts jsonb DEFAULT '{}'::jsonb, require_token boolean DEFAULT false, declarations jsonb DEFAULT '{}'::jsonb, replacements jsonb DEFAULT NULL::jsonb)
 RETURNS uploads
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare existing uploads; result uploads; new_bill bills; choice jsonb; earlier bills; begin
 select * into existing from uploads where id=target and uploaded_by=staff;
 if existing.id is not null and existing.status='confirmed' and existing.confirmed_at is not null then return existing; end if;
 if exists (
  select 1 from bills tb
  where tb.upload_id=target and nullif(trim(tb.invoice_reference),'') is not null
  and exists (
   select 1 from bills b2 join uploads u2 on u2.id=b2.upload_id
   where b2.upload_id<>target and u2.confirmed_at is not null and b2.cancelled_at is null
    and upper(trim(b2.invoice_reference))=upper(trim(tb.invoice_reference))
  )
 ) then
  raise exception 'An invoice with this number has already been submitted. Check this is not a duplicate scan before resubmitting.' using errcode = '23505';
 end if;
 -- Null means an older browser tab that cannot ask the question yet, so it is not enforced.
 if existing.id is not null and replacements is not null then
  if jsonb_typeof(replacements) <> 'object' then raise exception 'Say whether this bill replaces an earlier one' using errcode = '22023'; end if;
  perform app_set_actor(staff); perform gate_lock();
  for new_bill in select * from bills where upload_id=target loop
   choice := replacements -> new_bill.id::text;
   if jsonb_typeof(choice) = 'string' then
    select o.* into earlier from bills o where o.id::text = choice #>> '{}' and o.id in (select replacement_matches(new_bill.id)) for update;
    if earlier.id is null then raise exception 'The bill you said this replaces has changed. Refresh and answer again.' using errcode = '22023'; end if;
    -- Taking over the old bill's place in its group keeps the "waiting on other bills" count right.
    update bills set replaces_bill_id=earlier.id, group_id=coalesce(group_id,earlier.group_id) where id=new_bill.id;
    insert into audit_events(actor_id,bill_id,action,detail) values
     (staff,earlier.id,'cancellation_requested',jsonb_build_object('reason','Replaced by '||coalesce(nullif(trim(new_bill.invoice_reference),''),'a new bill'),'replacedBy',new_bill.id)),
     (staff,new_bill.id,'replaces_bill',jsonb_build_object('reason','Replaces '||coalesce(nullif(trim(earlier.invoice_reference),''),'an earlier bill'),'replaces',earlier.id));
   elsif choice is null and exists(select 1 from replacement_matches(new_bill.id)) then
    raise exception 'This customer already has a bill for the same vehicle and amount. Say whether % replaces it.', coalesce(nullif(trim(new_bill.invoice_reference),''),'this bill') using errcode = '22023';
   end if;
  end loop;
 end if;
 result := app_confirm_upload_before_duplicate_check(staff,target,tokens,contacts,require_token,declarations);
 perform app_bill_group_check_complete(g.group_id) from (select distinct group_id from bills where upload_id=target and replaces_bill_id is not null and group_id is not null) g;
 return result;
end $function$;

-- 5. Cancellers can see the bills they answer for -------------------------------------------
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
  or (public.current_role()='bp_team_leader' and p.role='service_advisor_bp' and p.branch_id is not distinct from public.current_branch_id())),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$function$;

-- 6. Server only: every one of these trusts the staff id it is given.
revoke all on function public.bill_cancel_by(uuid), public.require_bill_canceller(uuid,uuid), public.replacement_matches(uuid), public.clear_accessories_canceller(),
 public.app_cancel_bill(uuid,uuid,text), public.app_keep_bill(uuid,uuid), public.app_set_accessories_canceller(uuid,uuid,boolean),
 public.app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.app_cancel_bill(uuid,uuid,text), public.app_keep_bill(uuid,uuid), public.app_set_accessories_canceller(uuid,uuid,boolean),
 public.app_confirm_upload(uuid,uuid,jsonb,jsonb,boolean,jsonb,jsonb) to service_role;

-- 7. MV01A: Javad K A cancels the branch's accessories bills.
update public.profiles set can_cancel_accessories = true where staff_id = '1402568' and role = 'accessories' and active and branch_id is not null;

notify pgrst, 'reload schema';
commit;
