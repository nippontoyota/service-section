-- Found while testing the token-collision check: confirming an upload that
-- is already confirmed is meant to be a safe no-op (the inner function
-- already returns early for this), but the outer function's pre-checks --
-- payment route, and now the token-collision check -- ran before that guard,
-- so a repeat confirm call (e.g. a client retry after a dropped connection)
-- could fail instead of harmlessly succeeding. Add the same guard up front.
begin;

create or replace function public.app_confirm_upload(staff uuid,target uuid,tokens jsonb default '{}',contacts jsonb default '{}',require_token boolean default false)
returns uploads language plpgsql security definer set search_path=public as $$
declare result uploads; existing uploads; s settlement_cases; b bills; eff_token text; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() not in ('service_advisor','accessories','counter_sale') then raise exception 'Service advisor role required'; end if;
 select * into existing from uploads where id=target and uploaded_by=staff;
 if existing.id is null then raise exception 'Upload not found' using errcode='P0002'; end if;
 if existing.status='confirmed' and existing.confirmed_at is not null then return existing; end if;
 update bills set payment_route='ordinary' where upload_id=target and uploaded_by=staff and amount_paise is null
  and (field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or field_confidence->'document'->>'billType' like 'Extended warranty%')
  and amount_evidence like 'No monetary total stated;%';
 if exists(select 1 from bills where upload_id=target and payment_route is null) then raise exception 'Choose ordinary payment, insurance or credit for every invoice before submitting'; end if;
 for b in select * from bills where upload_id=target loop
  eff_token:=nullif(trim(coalesce(tokens->>b.id::text,b.token_number)),'');
  if eff_token is not null and exists(
   select 1 from bills other left join uploads ou on ou.id=other.upload_id
   where other.id<>b.id
    and not (other.customer_id is not null and other.customer_id=b.customer_id)
    and nullif(trim(case when other.upload_id=target then coalesce(tokens->>other.id::text,other.token_number) else other.token_number end),'')=eff_token
    and (other.upload_id=target or (ou.confirmed_at is not null and (ou.confirmed_at at time zone 'Asia/Kolkata')::date=(now() at time zone 'Asia/Kolkata')::date))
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

notify pgrst, 'reload schema';
commit;
