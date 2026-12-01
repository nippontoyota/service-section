-- Extended warranty invoices are billed to the manufacturer, not the customer.
-- lib/pdf/extract.ts now nulls their amount and lib/desk.ts's isSupportingNote
-- recognizes them, matching warranty/AMC notes everywhere else in the app.
-- This is the one remaining spot: the auto-bypass that sets payment_route to
-- 'ordinary' for supporting notes so they never block upload confirmation.
begin;

create or replace function public.app_confirm_upload(staff uuid,target uuid,tokens jsonb default '{}',contacts jsonb default '{}',require_token boolean default false)
returns uploads language plpgsql security definer set search_path=public as $$
declare result uploads; s settlement_cases; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale') then raise exception 'Service advisor role required'; end if;
 update bills set payment_route='ordinary' where upload_id=target and uploaded_by=staff and amount_paise is null
  and (field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or field_confidence->'document'->>'billType' like 'Extended warranty%')
  and amount_evidence like 'No monetary total stated;%';
 if exists(select 1 from bills where upload_id=target and payment_route is null) then raise exception 'Choose ordinary payment, insurance or credit for every invoice before submitting'; end if;
 for s in select distinct sc.* from settlement_cases sc join bills b on b.settlement_id=sc.id where b.upload_id=target and sc.state in ('draft','returned') loop perform validate_approval(s.id); end loop;
 result:=app_confirm_upload_before_tl(staff,target,tokens,contacts,require_token);
 for s in select distinct sc.* from settlement_cases sc join bills b on b.settlement_id=sc.id where b.upload_id=target and sc.state in ('draft','returned') loop
  if not exists(select 1 from bills b join uploads u on u.id=b.upload_id where b.settlement_id=s.id and u.confirmed_at is null) then
   perform app_approval_action(staff,gen_random_uuid(),jsonb_build_object('action','submit_request','settlementId',s.id,'revision',s.revision));
  end if;
 end loop;
 return result;
end $$;

notify pgrst, 'reload schema';
commit;
