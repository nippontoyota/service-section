-- Refuse files that are not a finished invoice or a warranty/AMC note. Bills already submitted are not touched.
begin;

CREATE OR REPLACE FUNCTION public.app_confirm_upload(staff uuid, target uuid, tokens jsonb DEFAULT '{}'::jsonb, contacts jsonb DEFAULT '{}'::jsonb, require_token boolean DEFAULT false, declarations jsonb DEFAULT '{}'::jsonb, replacements jsonb DEFAULT NULL::jsonb)
 RETURNS uploads
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare existing uploads; result uploads; new_bill bills; choice jsonb; earlier bills; problem text; begin
 select * into existing from uploads where id=target and uploaded_by=staff;
 if existing.id is not null and existing.status='confirmed' and existing.confirmed_at is not null then return existing; end if;
 -- A job card, preview or unreadable file can never be collected on, and it holds up the car's
 -- gate pass, so it is refused here. Mirrors submissionProblem() in lib/desk.ts.
 if existing.id is not null then
  for new_bill in select * from bills where upload_id=target order by page_from loop
   problem := case
    when new_bill.field_confidence->'document'->>'kind' = 'unknown' then case new_bill.field_confidence->'document'->>'billType'
     when 'Preview invoice' then 'This is a preview invoice. Upload the final invoice.'
     when 'Job card' then 'This is a job card, not an invoice. Upload the final invoice.'
     else 'This PDF was not recognised as an invoice. Upload the final invoice, or a warranty or AMC note.' end
    when nullif(trim(new_bill.invoice_reference),'') is null then 'No invoice number could be read. Upload the final invoice.'
    when new_bill.amount_paise is null and not coalesce((new_bill.field_confidence->'document'->>'kind' in ('warranty_note','amc_note')
      or new_bill.field_confidence->'document'->>'billType' like 'Extended warranty%')
      and new_bill.amount_evidence like 'No monetary total stated;%', false) then 'The invoice total could not be read. Upload the original digital invoice.'
   end;
   if problem is not null then raise exception '%', problem using errcode = '22023'; end if;
  end loop;
 end if;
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

notify pgrst, 'reload schema';
commit;
