-- Card as a payment method of its own, with the number printed on the card machine's slip.
-- Until now cashiers typed it under Other; those payments stay exactly as they were recorded.
begin;

-- Edits the two functions that check a method in place, and stops if either is not as expected.
do $mig$
declare
 item jsonb; pair jsonb; d text; found_n int;
 edits jsonb := jsonb_build_array(
  jsonb_build_object('f', 'app_desk_action(uuid,text,uuid,text,text,text)', 'p', jsonb_build_array(
   jsonb_build_array($a$in ('GPay','Demand Draft','Cheque') then$a$, $b$in ('GPay','Card','Demand Draft','Cheque') then$b$, 1),
   jsonb_build_array($a$raise exception 'Cheque number is required';$a$, $b$raise exception 'Cheque number is required';
    elsif payment_method = 'Card' then raise exception 'Card slip number is required';$b$, 1))),
  jsonb_build_object('f', 'app_settle_bills_before_tl(uuid,uuid,jsonb)', 'p', jsonb_build_array(
   jsonb_build_array($a$entry_method='Cash' then raise exception 'Cash is not valid for an insurer collection'$a$, $b$entry_method in ('Cash','Card') then raise exception '% is not valid for an insurer collection', entry_method$b$, 1),
   jsonb_build_array($a$entry_method in ('Cash','GPay','Cheque','Demand Draft')$a$, $b$entry_method in ('Cash','GPay','Card','Cheque','Demand Draft')$b$, 1),
   jsonb_build_array($a$in ('GPay','Cheque','Demand Draft')$a$, $b$in ('GPay','Card','Cheque','Demand Draft')$b$, 2))));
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
