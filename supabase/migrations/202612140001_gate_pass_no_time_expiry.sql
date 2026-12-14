begin;

-- A gate pass previously expired 24h after issuance regardless of use. For a
-- customer who pays online while abroad, the driver sent to collect the
-- vehicle can easily arrive more than 24h later, leaving a cleared payment
-- with no valid pass. Per the branch's request: drop the time-based window
-- entirely -- a pass now stays Valid until it is scanned (used) or revoked
-- by a later reissue, same as today's single-use/revoke rules otherwise.
create or replace function public.gate_result_before_documents(pass gate_passes)
returns jsonb language plpgsql set search_path = public as $$
declare result text; begin
 if pass.id is null then return jsonb_build_object('status','Invalid'); end if;
 result := case when pass.status='used' then 'Already used' when pass.status='revoked' then 'Revoked' else 'Valid' end;
 if result='Valid' and (
 exists(select 1 from gate_bills(pass.customer_id,pass.vehicle) b where not b.cleared)
 or exists(select 1 from gate_bills(pass.customer_id,pass.vehicle) b where not b.completed and not exists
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
end $$;

alter table public.gate_passes drop column expires_at;

notify pgrst, 'reload schema';
commit;
