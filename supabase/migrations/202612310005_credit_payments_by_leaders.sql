-- Who can record a payment:
--   cashier: everything, and now an insurer's payment too;
--   branch accounts: both shares of an insurance bill, and now a customer's payment on credit;
--   the leader or manager who approves requests: a customer's payment on credit.
-- Ordinary bills stay with the cashier. Cash or a cheque a leader takes settles the customer's bill at once,
-- but waits to be handed over, and joins the cashier's receipts on the day the cashier confirms having it.
begin;

alter table public.payments
 add column taken_by text not null default 'cashier' check (taken_by in ('cashier','accounts','leader')),
 add column handover_due boolean not null default false,
 add column handed_over_at timestamptz,
 add column handed_over_to uuid references public.profiles(id) on delete set null,
 add constraint payments_handover check (handover_due or handed_over_at is null);
create index payments_handover_waiting on public.payments(bill_id) where handover_due and handed_over_at is null;

-- Money a leader still holds. A payment the admin has reversed is no longer owed to anyone.
create function public.handover_waiting(p payments) returns boolean
language sql stable set search_path = public as $$
 select p.handover_due and p.handed_over_at is null and p.source <> 'reversal' and not p.is_archived
  and not exists(select 1 from payments r where r.reversal_of = p.id)
$$;

create or replace function public.app_settle_bills(staff uuid, request_id uuid, payload jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare e jsonb; actor profiles; b bills; kind text; owner profiles; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() = 'accounts_head' and public.current_branch_id() is null then raise exception 'This account can view but not change anything' using errcode = '42501'; end if;
 if payload->>'action' in ('arrange','update_settlement') then raise exception 'Refresh the workspace: advisors prepare requests and the TL approves them'; end if;
 if payload->>'action'='collect_batch' then
  select * into actor from profiles where id = staff;
  if actor.role not in ('cashier','accounts_head','team_leader','bp_team_leader') then raise exception 'Cashier role required'; end if;
  if actor.role in ('team_leader','bp_team_leader') then
   if not ((actor.role = 'team_leader' and actor.can_approve) or (actor.role = 'bp_team_leader' and actor.manager)) then raise exception 'Only the leader or manager who approves requests can record a payment'; end if;
   if payload->>'payer' is distinct from 'customer' then raise exception 'The cashier or accounts records an insurer''s payment'; end if;
  end if;
  for e in select value from jsonb_array_elements(payload->'entries') loop
   select * into b from bills where id=(e->>'billId')::uuid;
   if actor.role <> 'cashier' then
    select * into owner from profiles where id = b.uploaded_by;
    if b.id is null or owner.branch_id is distinct from actor.branch_id or (actor.role = 'bp_team_leader' and owner.role <> 'service_advisor_bp') then raise exception 'Bill not found'; end if;
    kind := (select s.kind from settlement_cases s where s.id = b.settlement_id);
    if kind is null then raise exception 'The cashier records payments on ordinary bills'; end if;
    if actor.role <> 'accounts_head' and kind <> 'credit' then raise exception 'Only payments on credit can be recorded here'; end if;
   end if;
   if b.cancelled_at is not null then raise exception 'This bill was cancelled. Collect on the bill that replaced it.'; end if;
   if not case_approved(b.settlement_id) then raise exception 'TL approval required'; end if;
  end loop;
 end if;
 perform app_settle_bills_before_tl(staff,request_id,payload);
 if payload->>'action'='revoke_settlement' then update settlement_cases set state='revoked',revision=revision+1 where id=(payload->>'settlementId')::uuid; end if;
end $$;

-- Edits the functions behind it in place, and stops if any is not as expected.
do $mig$
declare
 item jsonb; pair jsonb; d text; found_n int;
 edits jsonb := jsonb_build_array(
  jsonb_build_object('f', 'app_settle_bills_before_tl(uuid,uuid,jsonb)', 'p', jsonb_build_array(
   jsonb_build_array($a$not in ('cashier','super_admin','accounts_head') then$a$, $b$not in ('cashier','super_admin','accounts_head','team_leader','bp_team_leader') then$b$, 1),
   jsonb_build_array($a$public.current_role()='accounts_head' and op<>'collect_batch' then raise exception 'Accounts head can only record insurer collections'$a$,
    $b$public.current_role() in ('accounts_head','team_leader','bp_team_leader') and op<>'collect_batch' then raise exception 'Only payments can be recorded here'$b$, 1),
   jsonb_build_array($a$if op='arrange' or who<>'insurer' then$a$, $b$if op='arrange' then$b$, 1),
   jsonb_build_array($a$if public.current_role()<>'accounts_head' then raise exception 'Accounts head role required for insurer collections'$a$,
    $b$if public.current_role()='super_admin' then raise exception 'Cashier role required'$b$, 1),
   jsonb_build_array($a$payer,collection_id,recorded_by,source)$a$, $b$payer,collection_id,recorded_by,source,taken_by,handover_due)$b$, 1),
   jsonb_build_array($a$who,request_id,staff,'cashier');$a$, $b$who,request_id,staff,'cashier',
     case public.current_role() when 'cashier' then 'cashier' when 'accounts_head' then 'accounts' else 'leader' end,
     public.current_role() in ('team_leader','bp_team_leader') and entry_method not in ('GPay','Card','Bank Transfer'));$b$, 1))),
  -- A reversal follows its payment: money the cashier has confirmed comes back out of the receipts, money never handed over was never in them.
  jsonb_build_object('f', 'desk_action_before_tl(text,uuid,text,text,text)', 'p', jsonb_build_array(
   jsonb_build_array($a$recorded_by,source,reversal_of,reason)$a$, $b$recorded_by,source,reversal_of,reason,taken_by,handover_due,handed_over_at,handed_over_to)$b$, 1),
   jsonb_build_array($a$actor,'reversal',target,trim(reason));$a$, $b$actor,'reversal',target,trim(reason),
   p.taken_by,p.handover_due,case when p.handed_over_at is not null then now() end,p.handed_over_to);$b$, 1))),
  -- The cashier must keep seeing money not yet handed over, however old the bill is.
  jsonb_build_object('f', 'desk_is_old(bills,date)', 'p', jsonb_build_array(
   jsonb_build_array($a$max(y.recorded_at) last_at$a$, $b$max(greatest(y.recorded_at, y.handed_over_at)) last_at$b$, 1),
   jsonb_build_array($a$and (g.id is null or g.status = 'complete')$a$, $b$and (g.id is null or g.status = 'complete')
  and not exists(select 1 from payments w where w.bill_id = b.id and handover_waiting(w))$b$, 1))));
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

-- The cashier has the money in hand. Confirming twice changes nothing.
create function public.app_confirm_handover(staff uuid, targets jsonb) returns integer
language plpgsql security definer set search_path = public as $$
declare ids uuid[]; done integer; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() is distinct from 'cashier' then raise exception 'Only the cashier can confirm money handed over'; end if;
 if jsonb_typeof(targets) is distinct from 'array' or jsonb_array_length(targets) not between 1 and 200 then raise exception 'Choose the money you received'; end if;
 select array_agg(distinct value::uuid) into ids from jsonb_array_elements_text(targets);
 if (select count(*) from payments p join bills b on b.id = p.bill_id join profiles o on o.id = b.uploaded_by
  where p.id = any(ids) and p.handover_due and p.source <> 'reversal' and o.branch_id is not distinct from public.current_branch_id()) <> cardinality(ids) then raise exception 'Payment not found'; end if;
 if exists(select 1 from payments r where r.reversal_of = any(ids)) then raise exception 'The administrator has reversed one of these payments. Refresh and check again.'; end if;
 with got as (update payments p set handed_over_at = clock_timestamp(), handed_over_to = staff where p.id = any(ids) and p.handed_over_at is null returning p.*),
  noted as (insert into audit_events(actor_id,bill_id,action,detail)
   select staff, g.bill_id, 'handover_confirmed', jsonb_build_object('payment', g.id, 'amount_paise', g.amount_paise, 'method', g.method, 'from', g.recorded_by) from got g)
 select count(*) into done from got;
 return done;
end $$;

revoke all on function public.handover_waiting(payments), public.app_confirm_handover(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.handover_waiting(payments), public.app_confirm_handover(uuid,jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
