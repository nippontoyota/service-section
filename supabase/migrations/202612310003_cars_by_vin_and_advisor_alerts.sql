-- One car, several departments. Bills were tied together by the customer ID on the invoice, which many
-- accessories bills do not carry, so one car could look like two customers: a bill then waited for another
-- department's bill that was already here, and the cashier could not collect. The VIN is on nearly every
-- service, BP and accessories bill, so it now decides which bills belong to one car. Payments, credit and
-- customer records stay by customer, because one car's bills can be owed by different people.
begin;

create function public.car_vin(value text) returns text
language sql immutable as $$ select case when length(coalesce(value,'')) >= 17 and length(public.gate_vehicle(value)) = 17 then public.gate_vehicle(value) else '' end $$;

alter table public.bill_groups add column reminded_at timestamptz, add column reminded_by uuid references profiles(id) on delete set null;

-- The same rule as before, plus: an advisor sees colleagues' submitted bills for a car they have a bill for,
-- from the same visit only (within 7 days of their own bill).
create or replace function public.desk_visible_bills() returns setof bills
language sql stable security definer set search_path = public as $$
 with me as materialized (select p.* from profiles p where p.id = app_actor_id() and p.active and not p.must_change_password)
 select b.* from me cross join bills b join uploads u on u.id = b.upload_id join profiles up on up.id = b.uploaded_by
 where me.role = 'super_admin'
  or (me.role = 'accounts_head' and me.branch_id is null)
  or (me.role in ('service_advisor','accessories','counter_sale','service_advisor_bp')
   and (b.uploaded_by = me.id or b.customer_id in (select mine.customer_id from bills mine where mine.uploaded_by = app_actor_id() and mine.customer_id is not null)
    or (u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id and car_vin(b.vin) in (select car_vin(mine.vin) from bills mine where mine.uploaded_by = app_actor_id() and car_vin(mine.vin) <> '')
     and exists(select 1 from bills mine where mine.uploaded_by = me.id and car_vin(mine.vin) = car_vin(b.vin) and mine.created_at between b.created_at - interval '7 days' and b.created_at + interval '7 days'))))
  or (me.role = 'cashier' and u.confirmed_at is not null and case_approved(b.settlement_id) and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'accounts_head' and me.branch_id is not null and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'team_leader' and up.branch_id is not distinct from me.branch_id
   and (up.role = 'service_advisor' or b.settlement_id is not null
    or (u.confirmed_at is not null and me.can_approve
     and (up.role = 'counter_sale' or b.cancelled_by = me.id or (up.role = 'service_advisor_bp' and bill_cancel_by(b.id) = 'team_leader')))))
  or (me.role = 'accessories' and me.can_cancel_accessories and up.role = 'accessories' and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'counter_sale' and me.can_cancel_counter_sale and up.role = 'counter_sale' and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'bp_team_leader' and up.role = 'service_advisor_bp' and up.branch_id is not distinct from me.branch_id)
$$;

-- A new bill joins the open group for its car: by customer and plate as before, or by VIN when that group's
-- bills are from this visit (the last 7 days), so a match by VIN never mixes two visits. A new group first takes in bills the other departments
-- already submitted on this visit: the last 7 days, and the car has not left on them.
create or replace function public.app_bill_group_declare(staff uuid, bill_id uuid, has_other_bills boolean, departments text[] default null, total_count integer default null) returns bills
language plpgsql security definer set search_path = public as $$
declare b bills; v text; chassis text; branch uuid; existing_group bill_groups; new_group_id uuid; early uuid; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then raise exception 'Service advisor role required' using errcode = '42501'; end if;
 select * into b from bills where id = bill_id and uploaded_by = staff for update;
 if b.id is null then raise exception 'Bill not found' using errcode = 'P0002'; end if;
 if b.group_id is not null then return b; end if;
 v := gate_vehicle(b.vehicle_no_display); chassis := car_vin(b.vin); branch := public.current_branch_id();
 if v = '' and chassis = '' then return b; end if;
 select g.* into existing_group from bill_groups g where g.status = 'waiting' and ((v <> '' and g.customer_id = b.customer_id and g.vehicle = v)
   or (chassis <> '' and exists(select 1 from bills o join uploads u on u.id = o.upload_id join profiles p on p.id = o.uploaded_by where o.group_id = g.id and o.cancelled_at is null and car_vin(o.vin) = chassis
    and p.branch_id is not distinct from branch and coalesce(u.confirmed_at,o.created_at) >= b.created_at - interval '7 days')))
  order by (g.customer_id = b.customer_id) desc, g.created_at desc limit 1 for update;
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
   values(b.customer_id,coalesce(nullif(v,''),chassis),departments,total_count,staff) returning id into new_group_id;
  update bills set group_id = new_group_id where id = b.id;
  insert into audit_events(actor_id,bill_id,action,detail) values(staff,b.id,'declared_bill_group',jsonb_build_object('groupId',new_group_id,'departments',departments,'totalCount',total_count));
  for early in select o.id from bills o join uploads u on u.id = o.upload_id join profiles p on p.id = o.uploaded_by
   where o.id <> b.id and o.upload_id <> b.upload_id and o.group_id is null and o.cancelled_at is null and o.amount_paise is not null and u.confirmed_at > now() - interval '7 days'
    and p.branch_id is not distinct from branch and p.role = any(departments)
    and ((chassis <> '' and car_vin(o.vin) = chassis) or (v <> '' and o.customer_id = b.customer_id and gate_vehicle(o.vehicle_no_display) = v))
    and not exists(select 1 from bills r where r.replaces_bill_id = o.id and r.cancelled_at is null)
    and not exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = o.id and gp.status = 'used')
   order by u.confirmed_at desc, o.id limit total_count - 1 loop
   update bills set group_id = new_group_id where id = early;
   insert into audit_events(actor_id,bill_id,action,detail) values(staff,early,'joined_bill_group',jsonb_build_object('groupId',new_group_id));
  end loop;
 else
  return b;
 end if;
 perform app_bill_group_check_complete(new_group_id);
 select * into b from bills where id = b.id;
 return b;
end $$;

-- Advisors can now turn on phone alerts as well as leaders. The hidden profile behind "My bills" never
-- has a phone of its own: its alerts go to the account that owns it.
create or replace function public.push_eligible(p profiles) returns boolean
language sql stable set search_path = public as $$
 select p.active and p.bills_for is null and ((p.role = 'team_leader' and p.can_approve) or p.role in ('bp_team_leader','service_advisor','service_advisor_bp','accessories','counter_sale'))
$$;
create function public.push_phones(people uuid[]) returns jsonb
language sql stable security definer set search_path = public as $$
 select coalesce(jsonb_agg(jsonb_build_object('endpoint', k.endpoint, 'p256dh', k.p256dh, 'auth', k.auth)), '[]') from push_subscriptions k join profiles p on p.id = k.staff_id where p.id = any(people) and push_eligible(p)
$$;

-- Cancellation alerts stay with the leaders, now that accessories staff can have a phone on too.
do $mig$ declare d text := pg_get_functiondef('public.app_push_cancellations(uuid)'::regprocedure); begin
 if position('push_eligible(p) and p.role = bill_cancel_by(old.id)' in d) = 0 then raise exception 'app_push_cancellations has changed'; end if;
 execute replace(d, 'push_eligible(p) and p.role = bill_cancel_by(old.id)', 'push_eligible(p) and p.role <> ''accessories'' and p.role = bill_cancel_by(old.id)');
end $mig$;

-- The advisor's request was approved or returned. Someone who approved their own is not told.
create function public.app_push_decision(target uuid) returns jsonb
language sql stable security definer set search_path = public as $$
 select jsonb_build_object('state', s.state, 'kind', s.kind, 'bill_id', (select b.id from bills b where b.settlement_id = s.id order by b.id limit 1), 'phones', push_phones(array[coalesce(p.bills_for, p.id)]))
 from settlement_cases s join profiles p on p.id = s.recorded_by
 where s.id = target and not s.revoked and s.state in ('approved','returned') and coalesce(p.bills_for, p.id) is distinct from (case when s.state = 'approved' then s.approved_by end)
$$;

-- One alert for each advisor, however many of their bills this payment settled.
create function public.app_push_paid(targets jsonb) returns jsonb
language sql stable security definer set search_path = public as $$
 select coalesce(jsonb_agg(jsonb_build_object('bills', x.bills, 'amount_paise', x.amount, 'reference', x.reference, 'bill_id', x.bill_id, 'phones', push_phones(array[x.owner]))), '[]')
 from (select coalesce(p.bills_for, p.id) as owner, count(*) bills, sum(b.amount_paise) amount, min(b.invoice_reference) reference, (array_agg(b.id order by b.id))[1] bill_id
  from bills b join profiles p on p.id = b.uploaded_by where b.id in (select value::uuid from jsonb_array_elements_text(targets)) and b.status = 'paid' and b.cancelled_at is null group by 1) x
$$;

create function public.app_push_left(target_hash text) returns jsonb
language sql stable security definer set search_path = public as $$
 select coalesce(jsonb_agg(jsonb_build_object('bills', x.bills, 'reference', x.reference, 'bill_id', x.bill_id, 'phones', push_phones(array[x.owner]))), '[]')
 from (select coalesce(p.bills_for, p.id) as owner, count(*) bills, min(b.invoice_reference) reference, (array_agg(b.id order by b.id))[1] bill_id
  from gate_passes g join gate_pass_bills gb on gb.pass_id = g.id join bills b on b.id = gb.bill_id join profiles p on p.id = b.uploaded_by
  where g.code_hash = target_hash and g.status = 'used' group by 1) x
$$;

-- Asks the departments whose bill is missing. It shows in their BillDesk whether or not they have a phone on.
create function public.app_remind_group(staff uuid, target uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare g bill_groups; missing text[]; people uuid[]; begin
 perform app_set_actor(staff);
 select * into g from bill_groups where id = target for update;
 if g.id is null or not exists(select 1 from bills b where b.group_id = target and b.uploaded_by = staff) then raise exception 'Only staff with a bill for this car can send a reminder' using errcode = '42501'; end if;
 if g.status <> 'waiting' then raise exception 'Nothing is missing for this car any more. Refresh to see it.' using errcode = '22023'; end if;
 if g.reminded_at > now() - interval '30 minutes' then raise exception 'A reminder was sent less than 30 minutes ago' using errcode = '22023'; end if;
 missing := group_missing(g);
 update bill_groups set reminded_at = now(), reminded_by = staff where id = target;
 insert into audit_events(actor_id,action,detail) values(staff,'bill_reminder_sent',jsonb_build_object('groupId',target,'departments',missing));
 select array_agg(distinct coalesce(p.bills_for, p.id)) into people from profiles p where p.active and p.role = any(missing) and p.branch_id is not distinct from public.current_branch_id() and p.id <> staff;
 return jsonb_build_object('by', (select full_name from profiles where id = staff), 'departments', missing, 'phones', push_phones(coalesce(people, '{}')));
end $$;

-- Declared departments with no bill in the group. When each has one but the count is short, any of them may owe another.
create function public.group_missing(g bill_groups) returns text[]
language sql stable security definer set search_path = public as $$
 with here as (select distinct p.role from bills b join profiles p on p.id = b.uploaded_by where b.group_id = g.id and b.cancelled_at is null)
 select coalesce(nullif(array(select d from unnest(g.declared_departments) d where d not in (select role from here)), '{}'), g.declared_departments)
$$;

-- What other departments have asked this person's department for, in the last 3 days.
create function public.desk_asked() returns jsonb
language sql stable security definer set search_path = public as $$
 with me as materialized (select p.* from profiles p where p.id = app_actor_id())
 select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'vehicle', g.vehicle, 'at', g.reminded_at, 'by', by.full_name, 'by_role', by.role) order by g.reminded_at desc), '[]')
 from me join bill_groups g on g.status = 'waiting' and g.reminded_at > now() - interval '3 days' and me.role = any(group_missing(g)) and g.reminded_by <> me.id
  join profiles by on by.id = g.reminded_by and by.branch_id is not distinct from me.branch_id
 where me.role in ('service_advisor','accessories','counter_sale','service_advisor_bp')
$$;

create or replace function public.app_desk_current(staff uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ declare ids uuid[]; older integer; begin
 perform desk_enter(staff);
 select coalesce(array_agg(x.id) filter (where not x.old), '{}'), count(*) filter (where x.old) into ids, older from (select b.id, desk_is_old(b, desk_cutoff()) old from desk_visible_bills() b) x;
 return desk_payload(ids) || jsonb_build_object('as_of', now(), 'cutoff', desk_cutoff(), 'older', older, 'audit', '[]'::jsonb, 'asked', desk_asked(),
  'staff', coalesce((select jsonb_agg(p) from desk_visible_staff() p), '[]'), 'branches', coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br), '[]'));
end $$;

revoke all on function car_vin(text), push_phones(uuid[]), app_push_decision(uuid), app_push_paid(jsonb), app_push_left(text), app_remind_group(uuid,uuid), group_missing(bill_groups), desk_asked() from public, anon, authenticated;
grant execute on function app_push_decision(uuid), app_push_paid(jsonb), app_push_left(text), app_remind_group(uuid,uuid) to service_role;

notify pgrst, 'reload schema';
commit;
