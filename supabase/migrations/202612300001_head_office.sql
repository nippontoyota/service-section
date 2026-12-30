-- A head-office workspace for the global accounts head (role accounts_head with no branch). It sees every
-- branch and changes nothing. Totals and lists are worked out here and sent a page at a time, because
-- desk_snapshot would send every bill and its whole history from every branch.
begin;

create index if not exists payments_recorded_at on payments(recorded_at);
create index if not exists uploads_confirmed_at on uploads(confirmed_at);

create function public.head_office_check(staff uuid) returns void
language plpgsql security definer set search_path = public as $$ begin
 perform app_set_actor(staff);
 if public.current_role() is distinct from 'accounts_head' or public.current_branch_id() is not null
 then raise exception 'Head office access required' using errcode = '42501'; end if;
end $$;

-- One row for every submitted bill, with the one status it is counted under. The rules match isPaid,
-- isSupportingNote and billKind in lib/, so these totals agree with each branch's own pages.
create view public.head_bills with (security_invoker = true) as
select b.id, b.branch_id, b.uploaded_by, b.advisor, b.invoice_reference, b.customer_name, b.vehicle_no_display vehicle, b.token_number,
 b.job_card_reference, b.invoice_date, b.submitted_at, b.submitted_on, b.amount_paise, b.received, b.bill_type, b.counted_as status,
 case when b.counted_as in ('cancelled','no_payment','paid') then 0 else coalesce(b.amount_paise - b.received, 0) end owed
from (
 select b.*, p.branch_id, p.full_name advisor, u.confirmed_at submitted_at, (u.confirmed_at at time zone 'Asia/Kolkata')::date submitted_on,
  coalesce(got.paise, 0) received, b.field_confidence->'document'->>'billType' bill_type,
  case
   when b.cancelled_at is not null then 'cancelled'
   when b.amount_paise is null and b.amount_evidence like 'No monetary total stated;%'
    and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%') then 'no_payment'
   when b.approval_status = 'approved' and b.amount_paise = coalesce(got.paise, 0) then 'paid'
   when s.id is null then 'unpaid'
   when s.revoked or coalesce(s.state, 'legacy_approved') not in ('approved','legacy_approved') then 'approval'
   else s.kind
  end counted_as
 from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by
  left join settlement_cases s on s.id = b.settlement_id
  left join (select bill_id, sum(amount_paise)::bigint paise from payments where not is_archived group by bill_id) got on got.bill_id = b.id
 where u.confirmed_at is not null) b;

-- Invoice numbers run in order within a series such as TXK26-, so a number between two uploaded ones
-- that nobody uploaded is a gap. It is dated by the uploaded invoice after it. A jump of more than 500 is
-- a misread number or a new range, not 500 forgotten invoices, so it is left out. A series used by two
-- branches is counted under the one that uploads most of it.
create function public.head_missing(since date) returns table(branch_id uuid, series text, bill_type text, reference text, number bigint, from_day date, to_day date, after_reference text, before_reference text)
language sql stable security definer set search_path = public as $$
 with read as (
  select substring(ref from '^(.*[-/])[0-9]{3,7}$') series, substring(ref from '([0-9]{3,7})$') digits, h.branch_id, h.bill_type, coalesce(h.invoice_date, h.submitted_on) as day
  from (select upper(trim(invoice_reference)) ref, * from head_bills) h),
 seen as (select distinct on (r.series, r.digits::bigint) r.series, r.digits::bigint n, length(r.digits) width, r.day from read r where r.series is not null order by r.series, r.digits::bigint, r.day),
 steps as (select s.*, lag(s.n) over w previous, lag(s.day) over w previous_day from seen s window w as (partition by s.series order by s.n)),
 owner as (select distinct on (c.series) c.series, c.branch_id from (select r.series, r.branch_id, count(*) uploaded from read r where r.series is not null group by 1, 2) c order by c.series, c.uploaded desc, c.branch_id),
 kind as (select r.series, mode() within group (order by r.bill_type) bill_type from read r where r.series is not null group by 1)
 select o.branch_id, s.series, k.bill_type, s.series || lpad(g.n::text, s.width, '0'), g.n, least(s.previous_day, s.day), s.day,
  s.series || lpad(s.previous::text, s.width, '0'), s.series || lpad(s.n::text, s.width, '0')
 from steps s join owner o on o.series = s.series join kind k on k.series = s.series, generate_series(s.previous + 1, s.n - 1) g(n)
 where s.n - s.previous between 2 and 501 and (since is null or s.day >= since)
$$;

-- Every branch, including those that have not started. from_day and to_day apply to money collected.
create function public.app_head_overview(staff uuid, from_day date, to_day date) returns jsonb
language plpgsql security definer set search_path = public as $$ declare today date := (now() at time zone 'Asia/Kolkata')::date; begin
 perform head_office_check(staff);
 return (with bill as (
   select h.branch_id, count(*) bills, min(h.submitted_on) first_on, max(h.submitted_at) last_at,
    coalesce(sum(h.amount_paise) filter (where h.status not in ('cancelled','no_payment')), 0) billed,
    coalesce(sum(h.received) filter (where h.status not in ('cancelled','no_payment')), 0) received,
    coalesce(sum(h.owed) filter (where h.status = 'unpaid'), 0) unpaid, count(*) filter (where h.status = 'unpaid') unpaid_bills,
    count(*) filter (where h.status = 'unpaid' and h.submitted_on < today - 2) unpaid_old,
    coalesce(sum(h.owed) filter (where h.status = 'credit'), 0) credit, count(*) filter (where h.status = 'credit') credit_bills,
    coalesce(sum(h.owed) filter (where h.status = 'insurance'), 0) insurance, count(*) filter (where h.status = 'insurance') insurance_bills,
    coalesce(sum(h.owed) filter (where h.status = 'approval'), 0) approval, count(*) filter (where h.status = 'approval') approval_bills,
    count(*) filter (where h.amount_paise is null and h.status not in ('cancelled','no_payment')) unread
   from head_bills h group by 1),
  money as (
   select p.branch_id, coalesce(sum(y.amount_paise) filter (where y.payer is distinct from 'insurer'), 0) customers, coalesce(sum(y.amount_paise) filter (where y.payer = 'insurer'), 0) insurers, count(*) payments
   from payments y join bills b on b.id = y.bill_id join profiles p on p.id = b.uploaded_by
   where not y.is_archived and y.recorded_at >= from_day::timestamp at time zone 'Asia/Kolkata' and y.recorded_at < (to_day + 1)::timestamp at time zone 'Asia/Kolkata' group by 1),
  people as (select p.branch_id, count(*) staff from profiles p where p.active and p.bills_for is null and p.branch_id is not null group by 1),
  gaps as (select m.branch_id, count(*) missing from head_missing(today - 6) m group by 1)
  select jsonb_build_object('as_of', now(), 'branches', coalesce(jsonb_agg(jsonb_build_object('id', br.id, 'code', br.code, 'name', br.name, 'staff', coalesce(p.staff, 0),
   'bills', coalesce(b.bills, 0), 'first_on', b.first_on, 'last_at', b.last_at, 'billed', coalesce(b.billed, 0), 'received', coalesce(b.received, 0),
   'unpaid', coalesce(b.unpaid, 0), 'unpaid_bills', coalesce(b.unpaid_bills, 0), 'unpaid_old', coalesce(b.unpaid_old, 0), 'credit', coalesce(b.credit, 0), 'credit_bills', coalesce(b.credit_bills, 0),
   'insurance', coalesce(b.insurance, 0), 'insurance_bills', coalesce(b.insurance_bills, 0), 'approval', coalesce(b.approval, 0), 'approval_bills', coalesce(b.approval_bills, 0), 'unread', coalesce(b.unread, 0),
   'customers', coalesce(m.customers, 0), 'insurers', coalesce(m.insurers, 0), 'payments', coalesce(m.payments, 0), 'missing', coalesce(g.missing, 0)) order by br.name), '[]'))
  from branches br left join bill b on b.branch_id = br.id left join money m on m.branch_id = br.id left join people p on p.branch_id = br.id left join gaps g on g.branch_id = br.id);
end $$;

-- Newest first. `after` is the last row already shown, so new uploads never shift or repeat a row. The
-- counts cover everything that matches the search, whichever status is being shown.
create function public.app_head_invoices(staff uuid, filter jsonb, after jsonb default null, page_size integer default 50) returns jsonb
language plpgsql security definer set search_path = public as $$
declare branch uuid := (filter->>'branch')::uuid; wanted text := filter->>'status'; from_day date := (filter->>'from')::date; to_day date := (filter->>'to')::date;
 words text := lower(trim(coalesce(filter->>'query', ''))); code text := regexp_replace(upper(coalesce(filter->>'query', '')), '[^A-Z0-9]', '', 'g'); begin
 perform head_office_check(staff);
 return (with matched as materialized (
   select h.* from head_bills h
   where (branch is null or h.branch_id = branch) and (from_day is null or h.submitted_on >= from_day) and (to_day is null or h.submitted_on <= to_day)
    and (words = '' or position(words in lower(concat_ws(' ', h.invoice_reference, h.customer_name, h.vehicle, h.token_number, h.job_card_reference))) > 0
     or (length(code) >= 3 and (position(code in regexp_replace(upper(coalesce(h.invoice_reference, '')), '[^A-Z0-9]', '', 'g')) > 0 or position(code in regexp_replace(upper(coalesce(h.vehicle, '')), '[^A-Z0-9]', '', 'g')) > 0)))),
  page as (
   select m.* from matched m where (wanted is null or m.status = wanted)
    and (after is null or (m.submitted_at, m.id) < ((after->>'at')::timestamptz, (after->>'id')::uuid))
   order by m.submitted_at desc, m.id desc limit least(greatest(page_size, 1), 1000))
  select jsonb_build_object(
   'counts', (select coalesce(jsonb_object_agg(c.status, jsonb_build_object('bills', c.bills, 'billed', c.billed, 'owed', c.owed)), '{}') from (select m.status, count(*) bills, coalesce(sum(m.amount_paise), 0) billed, coalesce(sum(m.owed), 0) owed from matched m group by 1) c),
   'rows', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'branch_id', r.branch_id, 'invoice', r.invoice_reference, 'customer', r.customer_name, 'vehicle', r.vehicle, 'token', r.token_number, 'advisor', r.advisor,
     'invoice_date', r.invoice_date, 'at', r.submitted_at, 'day', r.submitted_on, 'amount', r.amount_paise, 'received', r.received, 'owed', r.owed, 'status', r.status, 'type', r.bill_type) order by r.submitted_at desc, r.id desc), '[]') from page r)));
end $$;

-- The gaps above, and whether the number is waiting unsubmitted in an advisor's drafts.
create function public.app_head_missing(staff uuid, branch uuid default null, since date default null) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform head_office_check(staff);
 return (with gap as materialized (select m.* from head_missing(since) m where branch is null or m.branch_id = branch)
  select jsonb_build_object('total', (select count(*) from gap),
   'groups', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', g.branch_id, 'series', g.series, 'type', g.bill_type, 'missing', g.missing) order by g.missing desc, g.series), '[]') from (select x.branch_id, x.series, x.bill_type, count(*) missing from gap x group by 1, 2, 3) g),
   'rows', (select coalesce(jsonb_agg(jsonb_build_object('branch_id', r.branch_id, 'series', r.series, 'type', r.bill_type, 'invoice', r.reference, 'from', r.from_day, 'to', r.to_day, 'after', r.after_reference, 'before', r.before_reference, 'draft_by', r.draft_by) order by r.to_day desc, r.series, r.number desc), '[]')
    from (select x.*, (select p.full_name from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by where u.confirmed_at is null and upper(trim(b.invoice_reference)) = x.reference limit 1) draft_by
     from gap x order by x.to_day desc, x.series, x.number desc limit 5000) r)));
end $$;

create function public.app_head_payments(staff uuid, filter jsonb, after jsonb default null, page_size integer default 50) returns jsonb
language plpgsql security definer set search_path = public as $$
declare branch uuid := (filter->>'branch')::uuid; wanted text := filter->>'method'; from_day date := (filter->>'from')::date; to_day date := (filter->>'to')::date;
 words text := lower(trim(coalesce(filter->>'query', ''))); code text := regexp_replace(upper(coalesce(filter->>'query', '')), '[^A-Z0-9]', '', 'g');
 typed text := regexp_replace(coalesce(filter->>'query', ''), '[₹,\s]', '', 'g'); paise bigint; whole boolean := false; begin
 perform head_office_check(staff);
 -- "1,750" also finds 1,750.50; with a decimal point it is an exact amount and never a reference.
 if typed ~ '^[0-9]{1,11}(\.[0-9]{1,2})?$' then paise := round(typed::numeric * 100); whole := position('.' in typed) = 0; if not whole then code := ''; end if; end if;
 return (with matched as materialized (
   select y.id, y.bill_id, y.amount_paise amount, y.method typed, y.transaction_id, y.recorded_at, y.reversal_of is not null reversal, by.full_name recorded_by, owner.branch_id, b.invoice_reference, b.customer_name, b.vehicle_no_display vehicle,
    -- Card was typed under "Other" before it had its own choice.
    case when y.payer = 'insurer' then 'Insurer' when y.method ~* '^other:.*\ycard\y' then 'Card' when y.method in ('Cash','GPay','Card','Cheque','Demand Draft') then y.method else 'Other' end method
   from payments y join bills b on b.id = y.bill_id join profiles owner on owner.id = b.uploaded_by left join profiles by on by.id = y.recorded_by
   where not y.is_archived and (branch is null or owner.branch_id = branch)
    and (from_day is null or y.recorded_at >= from_day::timestamp at time zone 'Asia/Kolkata') and (to_day is null or y.recorded_at < (to_day + 1)::timestamp at time zone 'Asia/Kolkata')
    and (words = '' or position(words in lower(b.customer_name)) > 0
     or (paise is not null and case when whole then trunc(abs(y.amount_paise) / 100) * 100 = paise else abs(y.amount_paise) = paise end)
     or (length(code) >= 3 and (position(code in regexp_replace(upper(coalesce(y.transaction_id, '')), '[^A-Z0-9]', '', 'g')) > 0
      or position(code in regexp_replace(upper(coalesce(b.invoice_reference, '')), '[^A-Z0-9]', '', 'g')) > 0 or position(code in regexp_replace(upper(coalesce(b.vehicle_no_display, '')), '[^A-Z0-9]', '', 'g')) > 0)))),
  page as (
   select m.* from matched m where (wanted is null or m.method = wanted)
    and (after is null or (m.recorded_at, m.id) < ((after->>'at')::timestamptz, (after->>'id')::uuid))
   order by m.recorded_at desc, m.id desc limit least(greatest(page_size, 1), 1000))
  select jsonb_build_object(
   'methods', (select coalesce(jsonb_object_agg(c.method, jsonb_build_object('payments', c.payments, 'amount', c.amount)), '{}') from (select m.method, count(*) payments, sum(m.amount) amount from matched m group by 1) c),
   'rows', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'bill_id', r.bill_id, 'branch_id', r.branch_id, 'invoice', r.invoice_reference, 'customer', r.customer_name, 'vehicle', r.vehicle, 'amount', r.amount, 'method', r.method,
     'typed', r.typed, 'reference', r.transaction_id, 'at', r.recorded_at, 'recorded_by', r.recorded_by, 'reversal', r.reversal) order by r.recorded_at desc, r.id desc), '[]') from page r)));
end $$;

-- The usual workspace shape for just these bills, so the credit page and bill window work unchanged.
create function public.head_snapshot(ids uuid[], history boolean) returns jsonb
language sql stable security definer set search_path = public as $$
 with bill as (select b.* from bills b where b.id = any(ids)), pay as (select y.* from payments y where y.bill_id = any(ids)),
 event as (select a.* from audit_events a where history and a.bill_id = any(ids)),
 people as (select uploaded_by id from bill union select approved_by from bill union select cancelled_by from bill union select recorded_by from pay union select actor_id from event)
 select jsonb_build_object('as_of', now(),
  'bills', coalesce((select jsonb_agg(to_jsonb(b) || jsonb_build_object(
    'settlement', (select case when history then to_jsonb(s) else to_jsonb(s) - 'submitted_snapshot' - 'approved_snapshot' - 'proposal' end from settlement_cases s where s.id = b.settlement_id),
    'group', (select to_jsonb(g) from bill_groups g where g.id = b.group_id),
    'replaced_by', (select jsonb_build_object('id', r.id, 'reference', r.invoice_reference) from bills r where r.replaces_bill_id = b.id and r.cancelled_at is null order by r.created_at desc limit 1),
    'replaces', (select jsonb_build_object('id', o.id, 'reference', o.invoice_reference, 'cancelled', o.cancelled_at is not null) from bills o where o.id = b.replaces_bill_id),
    'gate_completed', exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = b.id and gp.status = 'used'),
    'uploads', jsonb_build_object('original_filename', u.original_filename, 'confirmed_at', u.confirmed_at)) order by b.created_at desc) from bill b join uploads u on u.id = b.upload_id), '[]'),
  'payments', coalesce((select jsonb_agg(p order by p.occurred_at desc) from pay p), '[]'),
  'audit', coalesce((select jsonb_agg(a order by a.created_at desc) from event a), '[]'),
  'staff', coalesce((select jsonb_agg(p) from profiles p where p.id in (select id from people)), '[]'),
  'branches', coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br), '[]'))
$$;

create function public.app_head_credit(staff uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform head_office_check(staff);
 return head_snapshot(array(select h.id from head_bills h where h.status = 'credit'), false);
end $$;

-- One submitted bill with its history, and the same customer's other submitted bills.
create function public.app_head_bill(staff uuid, target uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ declare customer uuid; begin
 perform head_office_check(staff);
 select b.customer_id into customer from bills b join uploads u on u.id = b.upload_id where b.id = target and u.confirmed_at is not null;
 if not found then raise exception 'Bill not found' using errcode = 'P0002'; end if;
 return head_snapshot(array(select b.id from bills b join uploads u on u.id = b.upload_id where u.confirmed_at is not null and (b.id = target or b.customer_id = customer)), true);
end $$;

create function public.app_head_people(staff uuid, branch uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform head_office_check(staff);
 return (select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.full_name, 'role', p.role, 'manager', p.manager, 'bills', coalesce(h.bills, 0), 'last_at', h.last_at) order by p.role, p.full_name), '[]')
  -- Bills made on the "My bills" side belong to the person, not to the hidden profile behind it.
  from profiles p left join (select coalesce(o.bills_for, o.id) id, count(*) bills, max(b.submitted_at) last_at from head_bills b join profiles o on o.id = b.uploaded_by group by 1) h on h.id = p.id
  where p.branch_id = branch and p.active and p.bills_for is null);
end $$;

-- Until now a global accounts head could record an insurer's payment in any branch. Head office only
-- looks; each branch's own accounts head still records these. The rest of this function is unchanged.
create or replace function public.app_settle_bills(staff uuid, request_id uuid, payload jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare e jsonb; begin
 perform gate_lock(); perform app_set_actor(staff);
 if public.current_role() = 'accounts_head' and public.current_branch_id() is null then raise exception 'This account can view but not change anything' using errcode = '42501'; end if;
 if payload->>'action' in ('arrange','update_settlement') then raise exception 'Refresh the workspace: advisors prepare requests and the TL approves them'; end if;
 if payload->>'action'='collect_batch' then
  for e in select value from jsonb_array_elements(payload->'entries') loop
   if exists(select 1 from bills where id=(e->>'billId')::uuid and cancelled_at is not null) then raise exception 'This bill was cancelled. Collect on the bill that replaced it.'; end if;
   if exists(select 1 from bills where id=(e->>'billId')::uuid and not case_approved(settlement_id)) then raise exception 'TL approval required'; end if;
  end loop;
 end if;
 perform app_settle_bills_before_tl(staff,request_id,payload);
 if payload->>'action'='revoke_settlement' then update settlement_cases set state='revoked',revision=revision+1 where id=(payload->>'settlementId')::uuid; end if;
end $$;

revoke all on public.head_bills from public, anon, authenticated;
revoke all on function head_office_check(uuid), head_missing(date), head_snapshot(uuid[],boolean), app_head_overview(uuid,date,date), app_head_invoices(uuid,jsonb,jsonb,integer), app_head_missing(uuid,uuid,date), app_head_payments(uuid,jsonb,jsonb,integer), app_head_credit(uuid), app_head_bill(uuid,uuid), app_head_people(uuid,uuid) from public, anon, authenticated;
grant execute on function app_head_overview(uuid,date,date), app_head_invoices(uuid,jsonb,jsonb,integer), app_head_missing(uuid,uuid,date), app_head_payments(uuid,jsonb,jsonb,integer), app_head_credit(uuid), app_head_bill(uuid,uuid), app_head_people(uuid,uuid) to service_role;

notify pgrst, 'reload schema';
commit;
