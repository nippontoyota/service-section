begin;

-- A document with no monetary total is treated as needing no collection in two
-- places already -- the auto-route-to-ordinary update and the "declare other
-- bills" skip in app_confirm_upload_before_optional_tokens -- using
-- (document.kind in ('warranty_note','amc_note') or document.billType like
-- 'Extended warranty%'). gate_bills_before_tl, which decides whether a bill
-- blocks gate pass issuance, only checked the kind half, so an extended
-- warranty document classified via billType (document.kind left as 'invoice')
-- showed as permanently unpaid and blocked that customer's gate pass with no
-- way to clear it (seen in production for EWK26-00059 / SALIMKUMAR K).
create or replace function public.gate_bills_before_tl(customer uuid, registration text)
returns table(id uuid, reference text, cleared boolean, completed boolean)
language sql stable set search_path = public as $$
 select b.id,coalesce(nullif(b.invoice_reference,''),b.id::text),
 case when b.amount_paise is null and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%') and b.amount_evidence like 'No monetary total stated;%' then true
 else coalesce(b.amount_paise is not null and b.approval_status='approved' and
 (bill_payer_balance(b.id,'customer')+bill_payer_balance(b.id,'insurer')=0 or
 (not s.revoked and ((s.kind='insurance' and bill_payer_balance(b.id,'customer')=0) or
 (s.kind='credit' and bill_payer_balance(b.id,'customer')<=b.credit_limit_paise)))),false) end,
 exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used')
 from bills b join uploads u on u.id=b.upload_id left join settlement_cases s on s.id=b.settlement_id
 where b.customer_id=customer and gate_vehicle(b.vehicle_no_display)=registration and u.confirmed_at is not null
$$;

notify pgrst, 'reload schema';
commit;
