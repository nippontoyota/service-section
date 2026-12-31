-- Bank transfer (FT, NEFT, IMPS, RTGS) as a payment method of its own, with its reference number. Until now
-- cashiers typed "FT" under Other; those payments stay exactly as they were recorded.
begin;

-- Edits the functions that check or group a method in place, and stops if any is not as expected.
do $mig$
declare
 item jsonb; pair jsonb; d text; found_n int;
 edits jsonb := jsonb_build_array(
  jsonb_build_object('f', 'app_desk_action(uuid,text,uuid,text,text,text)', 'p', jsonb_build_array(
   jsonb_build_array($a$in ('GPay','Card','Demand Draft','Cheque') then$a$, $b$in ('GPay','Card','Bank Transfer','Demand Draft','Cheque') then$b$, 1))),
  jsonb_build_object('f', 'app_settle_bills_before_tl(uuid,uuid,jsonb)', 'p', jsonb_build_array(
   jsonb_build_array($a$entry_method in ('Cash','GPay','Card','Cheque','Demand Draft')$a$, $b$entry_method in ('Cash','GPay','Card','Bank Transfer','Cheque','Demand Draft')$b$, 1),
   jsonb_build_array($a$in ('GPay','Card','Cheque','Demand Draft')$a$, $b$in ('GPay','Card','Bank Transfer','Cheque','Demand Draft')$b$, 2))),
  jsonb_build_object('f', 'app_head_payments(uuid,jsonb,jsonb,integer)', 'p', jsonb_build_array(
   jsonb_build_array($a$y.method in ('Cash','GPay','Card','Cheque','Demand Draft')$a$, $b$y.method in ('Cash','GPay','Card','Bank Transfer','Cheque','Demand Draft')$b$, 1))));
begin
 for item in select value from jsonb_array_elements(edits) loop
  d := pg_get_functiondef(('public.' || (item->>'f'))::regprocedure);
  for pair in select value from jsonb_array_elements(item->'p') loop
   found_n := (length(d) - length(replace(d, pair->>0, ''))) / length(pair->>0);
   if found_n <> (pair->>2)::int then raise exception '%: % matches for %', item->>'f', found_n, pair->>0; end if;
   d := replace(d, pair->>0, pair->>1);
  end loop;
  execute d;
 end loop;
end $mig$;

notify pgrst, 'reload schema';
commit;
