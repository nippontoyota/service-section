-- An advisor types a full number plate and sees that car's past bills in their own branch, and any approved
-- credit its customers still owe there. This shows colleagues' bills, so it needs the whole plate, sends no
-- phone numbers or colleagues' names, and never opens the bill itself.
begin;

create function public.history_lines(ids uuid[], me uuid) returns jsonb
language sql stable security definer set search_path = public as $$
 select coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'reference', b.invoice_reference, 'vehicle', b.vehicle_no_display, 'name', b.customer_name, 'at', u.confirmed_at,
  'role', p.role, 'mine', b.uploaded_by = me, 'amount_paise', b.amount_paise, 'left_paise', greatest(0, b.amount_paise - paid.all_payers),
  'customer_left_paise', greatest(0, (case when s.kind = 'insurance' then coalesce(b.customer_share_paise, b.amount_paise) else b.amount_paise end) - paid.customer),
  'kind', s.kind, 'approved', s.id is not null and case_approved(s.id), 'due_date', case when s.kind = 'credit' then nullif(s.details->>'dueDate', '') end) order by u.confirmed_at desc, b.id), '[]')
 from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by left join settlement_cases s on s.id = b.settlement_id and not s.revoked
  cross join lateral (select coalesce(sum(y.amount_paise), 0) all_payers, coalesce(sum(y.amount_paise) filter (where y.payer = 'customer'), 0) customer from payments y where y.bill_id = b.id and not y.is_archived) paid
 where b.id = any(ids)
$$;

create function public.app_vehicle_history(staff uuid, plate text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare wanted text := gate_plate(plate); branch uuid; cars uuid[]; owners uuid[]; owed uuid[]; begin
 perform desk_enter(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale','service_advisor_bp') then raise exception 'Advisor role required' using errcode = '42501'; end if;
 if length(wanted) < 6 then raise exception 'Type the full number plate' using errcode = '22023'; end if;
 branch := public.current_branch_id();
 -- The VIN also finds this car's bills where the plate was blank or misread.
 with here as materialized (select b.id, b.customer_id, car_vin(b.vin) chassis, gate_plate(b.vehicle_no_display) = wanted as same_plate, u.confirmed_at at
   from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by where u.confirmed_at is not null and b.cancelled_at is null and p.branch_id is not distinct from branch)
 select coalesce(array_agg(h.id order by h.at desc, h.id), '{}'), coalesce(array_agg(distinct h.customer_id) filter (where h.customer_id is not null), '{}') into cars, owners
  from here h where h.same_plate or (h.chassis <> '' and h.chassis in (select x.chassis from here x where x.same_plate));
 select coalesce(array_agg(b.id), '{}') into owed from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by join settlement_cases s on s.id = b.settlement_id
  where (b.id = any(cars) or b.customer_id = any(owners)) and s.kind = 'credit' and case_approved(s.id) and u.confirmed_at is not null and b.cancelled_at is null and p.branch_id is not distinct from branch
   and b.amount_paise > (select coalesce(sum(y.amount_paise), 0) from payments y where y.bill_id = b.id and not y.is_archived);
 return jsonb_build_object('plate', wanted, 'total', cardinality(cars), 'bills', history_lines(cars[1:50], staff), 'credit', history_lines(owed, staff));
end $$;

revoke all on function history_lines(uuid[],uuid), app_vehicle_history(uuid,text) from public, anon, authenticated;
grant execute on function app_vehicle_history(uuid,text) to service_role;

notify pgrst, 'reload schema';
commit;
