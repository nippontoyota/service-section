-- Two branches can number their invoices from one series: Kollam and Thazhuthala BP both use TXF26-. Nobody
-- can tell whose a skipped number is, so it now belongs to both instead of to whichever uploads more. A
-- branch counts as sharing a series once it has two bills in it and at least a fiftieth of the largest
-- branch's, so one bill uploaded in the wrong place does not make it answer for another branch's gaps.
begin;

drop function public.head_missing(date);
create function public.head_missing(since date) returns table(branch_ids uuid[], series text, bill_type text, reference text, number bigint, from_day date, to_day date, after_reference text, before_reference text)
language sql stable security definer set search_path = public as $$
 with read as (
  select substring(ref from '^(.*[-/])[0-9]{3,7}$') series, substring(ref from '([0-9]{3,7})$') digits, h.branch_id, h.bill_type, coalesce(h.invoice_date, h.submitted_on) as day
  from (select upper(trim(invoice_reference)) ref, * from head_bills) h),
 seen as (select distinct on (r.series, r.digits::bigint) r.series, r.digits::bigint n, length(r.digits) width, r.day from read r where r.series is not null order by r.series, r.digits::bigint, r.day),
 steps as (select s.*, lag(s.n) over w previous, lag(s.day) over w previous_day from seen s window w as (partition by s.series order by s.n)),
 tally as (select r.series, r.branch_id, count(*) uploaded, max(count(*)) over (partition by r.series) most from read r where r.series is not null group by 1, 2),
 owner as (select t.series, array_agg(t.branch_id order by t.uploaded desc, t.branch_id) branch_ids from tally t where t.uploaded = t.most or (t.uploaded >= 2 and t.uploaded * 50 >= t.most) group by 1),
 kind as (select r.series, mode() within group (order by r.bill_type) bill_type from read r where r.series is not null group by 1)
 select o.branch_ids, s.series, k.bill_type, s.series || lpad(g.n::text, s.width, '0'), g.n, least(s.previous_day, s.day), s.day,
  s.series || lpad(s.previous::text, s.width, '0'), s.series || lpad(s.n::text, s.width, '0')
 from steps s join owner o on o.series = s.series join kind k on k.series = s.series, generate_series(s.previous + 1, s.n - 1) g(n)
 where s.n - s.previous between 2 and 501 and (since is null or s.day >= since)
$$;

-- A shared gap counts for each branch that shares it.
create or replace function public.app_head_overview(staff uuid, from_day date, to_day date) returns jsonb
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
  gaps as (select x.branch_id, count(*) missing from head_missing(today - 6) m, unnest(m.branch_ids) x(branch_id) group by 1)
  select jsonb_build_object('as_of', now(), 'branches', coalesce(jsonb_agg(jsonb_build_object('id', br.id, 'code', br.code, 'name', br.name, 'staff', coalesce(p.staff, 0),
   'bills', coalesce(b.bills, 0), 'first_on', b.first_on, 'last_at', b.last_at, 'billed', coalesce(b.billed, 0), 'received', coalesce(b.received, 0),
   'unpaid', coalesce(b.unpaid, 0), 'unpaid_bills', coalesce(b.unpaid_bills, 0), 'unpaid_old', coalesce(b.unpaid_old, 0), 'credit', coalesce(b.credit, 0), 'credit_bills', coalesce(b.credit_bills, 0),
   'insurance', coalesce(b.insurance, 0), 'insurance_bills', coalesce(b.insurance_bills, 0), 'approval', coalesce(b.approval, 0), 'approval_bills', coalesce(b.approval_bills, 0), 'unread', coalesce(b.unread, 0),
   'customers', coalesce(m.customers, 0), 'insurers', coalesce(m.insurers, 0), 'payments', coalesce(m.payments, 0), 'missing', coalesce(g.missing, 0)) order by br.name), '[]'))
  from branches br left join bill b on b.branch_id = br.id left join money m on m.branch_id = br.id left join people p on p.branch_id = br.id left join gaps g on g.branch_id = br.id);
end $$;

create or replace function public.app_head_missing(staff uuid, branch uuid default null, since date default null) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform head_office_check(staff);
 return (with gap as materialized (select m.* from head_missing(since) m where branch is null or branch = any(m.branch_ids))
  select jsonb_build_object('total', (select count(*) from gap),
   'groups', (select coalesce(jsonb_agg(jsonb_build_object('branch_ids', g.branch_ids, 'series', g.series, 'type', g.bill_type, 'missing', g.missing) order by g.missing desc, g.series), '[]') from (select x.branch_ids, x.series, x.bill_type, count(*) missing from gap x group by 1, 2, 3) g),
   'rows', (select coalesce(jsonb_agg(jsonb_build_object('branch_ids', r.branch_ids, 'series', r.series, 'type', r.bill_type, 'invoice', r.reference, 'from', r.from_day, 'to', r.to_day, 'after', r.after_reference, 'before', r.before_reference, 'draft_by', r.draft_by) order by r.to_day desc, r.series, r.number desc), '[]')
    from (select x.*, (select p.full_name from bills b join uploads u on u.id = b.upload_id join profiles p on p.id = b.uploaded_by where u.confirmed_at is null and upper(trim(b.invoice_reference)) = x.reference limit 1) draft_by
     from gap x order by x.to_day desc, x.series, x.number desc limit 5000) r)));
end $$;

revoke all on function head_missing(date) from public, anon, authenticated;

notify pgrst, 'reload schema';
commit;
