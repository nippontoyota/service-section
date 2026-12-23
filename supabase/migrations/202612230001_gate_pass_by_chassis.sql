begin;

-- New cars have no number plate yet, so their bills could never get a gate pass. The
-- chassis number (VIN) now identifies the vehicle when there is no plate. It also ties
-- together every bill for one car: accessories invoices often carry no customer ID, so
-- the same car sat under two customer records and one bill could leave the other unpaid.

-- The plate as printed, or blank. "MV01 GSJ26" is a branch code and job-card series that
-- the PDF reader picks up as a plate when the invoice has none.
create or replace function public.gate_plate(value text) returns text language sql immutable set search_path = public as $$
 select case when v ~ '^[A-Z]{2}[0-9]{2}[A-Z]?(GSJ|BPJ|BPE)[0-9]{2}$' then '' else v end from (select gate_vehicle(value) v) x
$$;

-- Every live submitted bill for one vehicle: the customer's bills with this plate, and any
-- bill in the same branch with the same chassis. With neither, only the customer's bills
-- that also have neither (counter sales).
create or replace function public.gate_bills(customer uuid, registration text, chassis text)
returns table(id uuid, reference text, cleared boolean, completed boolean) language sql stable set search_path = public as $$
 with car as (
  select array(
   select chassis where chassis <> ''
   union
   select b.vin from bills b join uploads u on u.id = b.upload_id
   where registration <> '' and b.customer_id = customer and gate_plate(b.vehicle_no_display) = registration
    and b.vin <> '' and u.confirmed_at is not null and b.cancelled_at is null) vins
 )
 select b.id, coalesce(nullif(b.invoice_reference, ''), b.id::text),
  (case when b.amount_paise is null and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%') and b.amount_evidence like 'No monetary total stated;%' then true
   else coalesce(b.amount_paise is not null and b.approval_status = 'approved' and
    (bill_payer_balance(b.id, 'customer') + bill_payer_balance(b.id, 'insurer') = 0 or
    (not s.revoked and ((s.kind = 'insurance' and bill_payer_balance(b.id, 'customer') = 0) or
    (s.kind = 'credit' and bill_payer_balance(b.id, 'customer') <= b.credit_limit_paise)))), false) end)
   and case_approved(b.settlement_id) and (s.id is null or s.state = 'legacy_approved' or s.acknowledged_at is not null),
  exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = b.id and gp.status = 'used')
 from car cross join bills b join uploads u on u.id = b.upload_id left join settlement_cases s on s.id = b.settlement_id
 where u.confirmed_at is not null and b.cancelled_at is null and (
  (b.customer_id = customer and gate_plate(b.vehicle_no_display) = registration
   and (registration <> '' or (chassis = '' and b.vin = '')))
  or (b.vin = any(car.vins) and exists(select 1 from customers mine join customers theirs
   on split_part(theirs.identity_key, ':', 1) = split_part(mine.identity_key, ':', 1)
   where mine.id = customer and theirs.id = b.customer_id)))
$$;

create or replace function public.gate_result_before_documents(pass gate_passes)
returns jsonb language plpgsql set search_path = public as $$
declare result text; begin
 if pass.id is null then return jsonb_build_object('status','Invalid'); end if;
 result := case when pass.status='used' then 'Already used' when pass.status='revoked' then 'Revoked' else 'Valid' end;
 if result='Valid' and (
 exists(select 1 from gate_bills(pass.customer_id,pass.vehicle,pass.vin) b where not b.cleared)
 or exists(select 1 from gate_bills(pass.customer_id,pass.vehicle,pass.vin) b where not b.completed and not exists
 (select 1 from gate_pass_bills gb where gb.pass_id=pass.id and gb.bill_id=b.id))
 or not exists(select 1 from gate_pass_bills where pass_id=pass.id)
 ) then result:='Payment not cleared'; end if;
 return jsonb_build_object('status',result,'id',pass.id,'customerName',pass.customer_name,
 'vehicle',pass.vehicle,'issuer',pass.issuer_name,'exitAt',pass.exit_at);
end $$;

create or replace function public.app_issue_gate_pass_before_documents(staff uuid, target uuid, phone text, pass_id uuid, pass_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b bills; p gate_passes; registration text; ids uuid[]; blocked jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() <> 'cashier' then raise exception 'Cashier role required' using errcode = '42501'; end if;
 if phone is null or phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Valid customer WhatsApp number required'; end if;
 select * into b from bills where id = target;
 if b.id is null or not exists(select 1 from uploads where id = b.upload_id and confirmed_at is not null)
  or (select branch_id from profiles where id = b.uploaded_by) is distinct from public.current_branch_id()
 then raise exception 'Select a submitted bill from your branch'; end if;
 if nullif(trim(b.customer_name), '') is null or not exists(select 1 from customers where id = b.customer_id and identity_key not like '%:UNMATCHED:%')
 then raise exception 'The customer could not be identified from this bill, so a gate pass cannot be issued'; end if;
 registration := gate_plate(b.vehicle_no_display);
 if registration = '' and b.vin <> '' then
  -- Security can check a plate more easily, so use one if another bill for this car has it.
  select gate_plate(o.vehicle_no_display) into registration from gate_bills(b.customer_id, '', b.vin) g join bills o on o.id = g.id
   where gate_plate(o.vehicle_no_display) <> '' order by o.created_at desc limit 1;
  registration := coalesce(registration, b.vin);
 end if;
 if registration = '' and (select role from profiles where id = b.uploaded_by) <> 'counter_sale'
 then raise exception 'This bill has no vehicle number and no chassis number, so a gate pass cannot be issued'; end if;
 if b.cancelled_at is not null then return jsonb_build_object('error', 'This bill was cancelled. Issue the gate pass from the bill that replaced it.'); end if;
 if exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = target and gp.status = 'used')
 then return jsonb_build_object('error', 'This bill already covered a completed exit. Select newly submitted bills for a later visit.'); end if;
 select jsonb_agg(jsonb_build_object('id', g.id, 'reference', g.reference)) into blocked from gate_bills(b.customer_id, registration, b.vin) g where not g.cleared;
 if blocked is not null then return jsonb_build_object('error', 'Payment not cleared. Settle or correct these bills first.', 'blockers', blocked); end if;
 select array_agg(g.id order by g.id) into ids from gate_bills(b.customer_id, registration, b.vin) g where not g.completed;
 if coalesce(cardinality(ids), 0) = 0 then return jsonb_build_object('error', 'New submitted bills are required for another exit.'); end if;
 -- The same car can be reached from bills under two customer records. One active pass covers
 -- a set of bills, whichever bill it was issued from, so the car cannot leave twice.
 select * into p from gate_passes gp where gp.status = 'active'
  and ids = (select array_agg(gb.bill_id order by gb.bill_id) from gate_pass_bills gb where gb.pass_id = gp.id) limit 1;
 if p.id is not null then
 update gate_passes set recipient = phone where id = p.id returning * into p;
 else
 update gate_passes gp set status = 'revoked' where gp.status = 'active' and ((gp.customer_id = b.customer_id and gp.vehicle = registration)
  or exists(select 1 from gate_pass_bills gb where gb.pass_id = gp.id and gb.bill_id = any(ids)));
 insert into gate_passes(id, code_hash, customer_id, customer_name, vehicle, vin, customer_reference, issuer_id, issuer_name, recipient)
 select pass_id, pass_hash, b.customer_id, b.customer_name, registration, b.vin, coalesce(b.customer_reference, ''), staff, full_name, phone from profiles where id = staff returning * into p;
 insert into gate_pass_bills(pass_id, bill_id) select p.id, unnest(ids);
 end if;
 insert into audit_events(actor_id, bill_id, action, detail) values(staff, target, 'gate_pass_prepared', jsonb_build_object('pass_id', p.id));
 return gate_result(p);
end $$;

drop function public.gate_bills(uuid, text);
drop function public.gate_bills_before_tl(uuid, text);
revoke all on function public.gate_plate(text), public.gate_bills(uuid, text, text) from public, anon, authenticated;

notify pgrst, 'reload schema';
commit;
