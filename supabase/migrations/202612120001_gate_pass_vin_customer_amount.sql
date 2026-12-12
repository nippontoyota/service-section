begin;

alter table public.gate_passes add column if not exists vin text not null default '';
alter table public.gate_passes add column if not exists customer_reference text not null default '';

-- Backfill from any already-linked bill (all bills on a pass share one customer+vehicle).
update public.gate_passes p set
  vin = coalesce((select b.vin from gate_pass_bills gb join bills b on b.id = gb.bill_id
    where gb.pass_id = p.id and b.vin <> '' order by b.created_at limit 1), ''),
  customer_reference = coalesce((select b.customer_reference from gate_pass_bills gb join bills b on b.id = gb.bill_id
    where gb.pass_id = p.id and nullif(b.customer_reference, '') is not null order by b.created_at limit 1), '');

create or replace function public.gate_result(pass public.gate_passes) returns jsonb
language plpgsql set search_path = public as $$
declare result jsonb; begin
 result := gate_result_before_documents(pass);
 if pass.id is null then return result; end if;
 return result || jsonb_build_object('number', pass.number, 'issuedAt', pass.issued_at, 'issuedBy', pass.issuer_name,
  'documents', pass.documents, 'vin', pass.vin, 'customerReference', pass.customer_reference);
end $$;

create or replace function public.app_issue_gate_pass_before_documents(staff uuid, target uuid, phone text, pass_id uuid, pass_hash text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare b bills; p gate_passes; registration text; ids uuid[]; blocked jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() <> 'cashier' then raise exception 'Cashier role required' using errcode = '42501'; end if;
 if phone is null or phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'Valid customer WhatsApp number required'; end if;
 select * into b from bills where id = target;
 registration := gate_vehicle(b.vehicle_no_display);
 if b.id is null or registration = '' or nullif(trim(b.customer_name), '') is null
 or not exists(select 1 from customers where id = b.customer_id and identity_key not like '%:UNMATCHED:%')
 or not exists(select 1 from uploads where id = b.upload_id and confirmed_at is not null)
 or (select branch_id from profiles where id = b.uploaded_by) is distinct from public.current_branch_id()
 then raise exception 'Identified customer, vehicle registration and submitted bill required'; end if;
 if exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = target and gp.status = 'used')
 then return jsonb_build_object('error', 'This bill already covered a completed exit. Select newly submitted bills for a later visit.'); end if;
 select jsonb_agg(jsonb_build_object('id', g.id, 'reference', g.reference)) into blocked from gate_bills(b.customer_id, registration) g where not g.cleared;
 if blocked is not null then return jsonb_build_object('error', 'Payment not cleared. Settle or correct these bills first.', 'blockers', blocked); end if;
 select array_agg(g.id order by g.id) into ids from gate_bills(b.customer_id, registration) g where not g.completed;
 if coalesce(cardinality(ids), 0) = 0 then return jsonb_build_object('error', 'New submitted bills are required for another exit.'); end if;
 select * into p from gate_passes where customer_id = b.customer_id and vehicle = registration and status = 'active';
 if p.id is not null and p.expires_at > clock_timestamp()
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
end $$;

create or replace function public.app_issue_gate_pass(staff uuid, target uuid, phone text, pass_id uuid, pass_hash text, document_details jsonb default '[]')
returns jsonb language plpgsql security definer set search_path = public as $$
declare result jsonb; p gate_passes; candidate jsonb; entry jsonb; begin
 perform gate_lock();
 if jsonb_typeof(document_details) is distinct from 'array' or jsonb_array_length(document_details) > 100 then raise exception 'Invalid job details'; end if;
 for entry in select value from jsonb_array_elements(document_details) loop
  if length(coalesce(entry->>'jobNumber', '')) > 100 or (nullif(entry->>'jobDate', '') is not null and (entry->>'jobDate') !~ '^\d{4}-\d{2}-\d{2}$') then raise exception 'Invalid job reference or date'; end if;
  if nullif(entry->>'jobDate', '') is not null then perform (entry->>'jobDate')::date; end if;
 end loop;
 if (select count(*) from jsonb_array_elements(document_details)) <> (select count(distinct value->>'billId') from jsonb_array_elements(document_details)) then raise exception 'Duplicate job details'; end if;
 result := app_issue_gate_pass_before_documents(staff, target, phone, pass_id, pass_hash);
 if result ? 'error' then return result; end if;
 select * into p from gate_passes where id = (result->>'id')::uuid;
 if exists(select 1 from jsonb_array_elements(document_details) d where not exists(select 1 from gate_pass_bills gb where gb.pass_id = p.id and gb.bill_id::text = d->>'billId')) then raise exception 'Job details must belong to this gate pass'; end if;
 select jsonb_agg(jsonb_build_object('billId', b.id, 'invoiceNumber', b.invoice_reference, 'invoiceDate', b.invoice_date,
 'jobNumber', coalesce(nullif(trim(d.value->>'jobNumber'), ''), b.job_card_reference), 'jobDate', nullif(d.value->>'jobDate', ''), 'amount', b.amount_paise) order by b.invoice_date, b.id)
 into candidate from gate_pass_bills gb join bills b on b.id = gb.bill_id
 left join lateral (select value from jsonb_array_elements(document_details) where value->>'billId' = b.id::text) d on true where gb.pass_id = p.id;
 if p.id = pass_id or p.documents = '[]' then
  update gate_passes set documents = coalesce(candidate, '[]') where id = p.id returning * into p;
 elsif document_details <> '[]' and p.documents <> candidate then
  raise exception 'An active pass already has saved job details. Its document cannot be changed on reissue';
 end if;
 return gate_result(p);
end $$;

notify pgrst, 'reload schema';
commit;
