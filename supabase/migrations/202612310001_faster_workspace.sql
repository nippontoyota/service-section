-- Every load, every save and a refresh each minute sent a person all their branch's bills with the whole
-- history of each: 4.3 MB at Muvattupuzha, growing daily, against a 4.5 MB limit on one answer. Now the
-- workspace sends unfinished bills and those touched in the last week. Older finished ones follow once, in
-- pages, and a bill's history is read when that bill is opened. Who can see which bill does not change.
begin;

-- The one place that says which bills a person can see. Same rule as before, reading the person once.
create function public.desk_visible_bills() returns setof bills
language sql stable security definer set search_path = public as $$
 with me as materialized (select p.* from profiles p where p.id = app_actor_id() and p.active and not p.must_change_password)
 select b.* from me cross join bills b join uploads u on u.id = b.upload_id join profiles up on up.id = b.uploaded_by
 where me.role = 'super_admin'
  or (me.role = 'accounts_head' and me.branch_id is null)
  or (me.role in ('service_advisor','accessories','counter_sale','service_advisor_bp')
   and (b.uploaded_by = me.id or b.customer_id in (select mine.customer_id from bills mine where mine.uploaded_by = app_actor_id() and mine.customer_id is not null)))
  or (me.role = 'cashier' and u.confirmed_at is not null and case_approved(b.settlement_id) and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'accounts_head' and me.branch_id is not null and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'team_leader' and up.branch_id is not distinct from me.branch_id
   and (up.role = 'service_advisor' or b.settlement_id is not null
    or (u.confirmed_at is not null and me.can_approve
     and (up.role = 'counter_sale' or b.cancelled_by = me.id or (up.role = 'service_advisor_bp' and bill_cancel_by(b.id) = 'team_leader')))))
  or (me.role = 'accessories' and me.can_cancel_accessories and up.role = 'accessories' and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'counter_sale' and me.can_cancel_counter_sale and up.role = 'counter_sale' and u.confirmed_at is not null and up.branch_id is not distinct from me.branch_id)
  or (me.role = 'bp_team_leader' and up.role = 'service_advisor_bp' and up.branch_id is not distinct from me.branch_id)
$$;

create function public.desk_visible_staff() returns setof profiles
language sql stable security definer set search_path = public as $$
 with me as materialized (select p.* from profiles p where p.id = app_actor_id() and p.active and not p.must_change_password)
 select p.* from me cross join profiles p
 where me.role = 'super_admin'
  or (me.role = 'accounts_head' and me.branch_id is null)
  or (me.role in ('cashier','team_leader','accounts_head') and p.branch_id is not distinct from me.branch_id)
  or (me.role in ('service_advisor','accessories','counter_sale','service_advisor_bp') and (p.id = me.id or (p.role in ('service_advisor','accessories','counter_sale','service_advisor_bp','team_leader') and p.branch_id is not distinct from me.branch_id)))
  or (me.role = 'bp_team_leader' and p.branch_id is not distinct from me.branch_id
   and (p.role = 'service_advisor_bp' or (p.role in ('service_advisor','accessories','counter_sale') and me.manager)))
$$;

-- Finished, and nothing has happened to it since the cut-off. A settled request stays current until its
-- receipt is issued, and anything that changes an old bill makes it current again.
create function public.desk_is_old(b bills, cut date) returns boolean
language sql stable security definer set search_path = public as $$
 select u.confirmed_at is not null
  and greatest(u.confirmed_at, b.updated_at, b.cancelled_at, s.approved_at, s.receipt_issued_at, paid.last_at) < cut::timestamp at time zone 'Asia/Kolkata'
  and (g.id is null or g.status = 'complete')
  and (b.cancelled_at is not null or ((s.id is null or s.revoked or s.receipt_number is not null)
   and ((b.approval_status = 'approved' and b.amount_paise = coalesce(paid.paise, 0))
    or (b.amount_paise is null and b.amount_evidence like 'No monetary total stated;%'
     and (b.field_confidence->'document'->>'kind' in ('warranty_note','amc_note') or b.field_confidence->'document'->>'billType' like 'Extended warranty%')))))
 from uploads u left join settlement_cases s on s.id = b.settlement_id left join bill_groups g on g.id = b.group_id
  cross join lateral (select sum(y.amount_paise) paise, max(y.recorded_at) last_at from payments y where y.bill_id = b.id and not y.is_archived) paid
 where u.id = b.upload_id
$$;

-- Bills with their payments, without columns no screen reads.
create function public.desk_payload(ids uuid[]) returns jsonb
language sql stable security definer set search_path = public as $$
 with me as materialized (select p.role from profiles p where p.id = app_actor_id())
 select jsonb_build_object(
  'bills', coalesce((select jsonb_agg((to_jsonb(b) - array['connection_key','connection_key_type','vehicle_no_norm','payment_batch_id','delete_after','paid_at','paid_by','updated_at'])
    || jsonb_build_object('field_confidence', jsonb_build_object('document', b.field_confidence->'document'),
    'settlement', (select to_jsonb(s) - 'submitted_snapshot' - 'approved_snapshot' from settlement_cases s where s.id = b.settlement_id),
    'group', (select to_jsonb(g) from bill_groups g where g.id = b.group_id),
    'cancel_by', case when me.role in ('team_leader','bp_team_leader','accessories','counter_sale') then bill_cancel_by(b.id) end,
    'replaced_by', (select jsonb_build_object('id', r.id, 'reference', r.invoice_reference) from bills r where r.replaces_bill_id = b.id and r.cancelled_at is null order by r.created_at desc limit 1),
    'replaces', (select jsonb_build_object('id', o.id, 'reference', o.invoice_reference, 'cancelled', o.cancelled_at is not null) from bills o where o.id = b.replaces_bill_id),
    'gate_completed', exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id = gb.pass_id where gb.bill_id = b.id and gp.status = 'used'),
    -- Only someone who uploads is warned about a file that was sent before.
    'uploads', jsonb_build_object('original_filename', u.original_filename, 'confirmed_at', u.confirmed_at)
     || case when me.role in ('service_advisor','accessories','counter_sale','service_advisor_bp') then jsonb_build_object('file_hash', u.file_hash) else '{}' end) order by b.created_at desc, b.id desc)
   from me cross join bills b join uploads u on u.id = b.upload_id where b.id = any(ids)), '[]'),
  'payments', coalesce((select jsonb_agg(y order by y.occurred_at desc) from payments y where y.bill_id = any(ids)), '[]'))
$$;

create function public.desk_enter(staff uuid) returns void
language plpgsql security definer set search_path = public as $$ begin
 perform app_set_actor(staff);
 if public.current_role() = 'security' then raise exception 'Financial workspace not accessible' using errcode = '42501'; end if;
end $$;
create function public.desk_cutoff() returns date
language sql stable set search_path = public as $$ select (now() at time zone 'Asia/Kolkata')::date - 7 $$;

create function public.app_desk_current(staff uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ declare ids uuid[]; older integer; begin
 perform desk_enter(staff);
 select coalesce(array_agg(x.id) filter (where not x.old), '{}'), count(*) filter (where x.old) into ids, older from (select b.id, desk_is_old(b, desk_cutoff()) old from desk_visible_bills() b) x;
 return desk_payload(ids) || jsonb_build_object('as_of', now(), 'cutoff', desk_cutoff(), 'older', older, 'audit', '[]'::jsonb,
  'staff', coalesce((select jsonb_agg(p) from desk_visible_staff() p), '[]'), 'branches', coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br), '[]'));
end $$;

-- `after` is the last bill of the page before; `next` is null once there are no more.
create function public.app_desk_older(staff uuid, after jsonb default null, page_size integer default 400) returns jsonb
language plpgsql security definer set search_path = public as $$ declare ids uuid[]; size integer := least(greatest(page_size, 1), 500); begin
 perform desk_enter(staff);
 select coalesce(array_agg(x.id order by x.created_at desc, x.id desc), '{}') into ids from (select b.id, b.created_at from desk_visible_bills() b
  where desk_is_old(b, desk_cutoff()) and (after is null or (b.created_at, b.id) < ((after->>'at')::timestamptz, (after->>'id')::uuid)) order by b.created_at desc, b.id desc limit size) x;
 return desk_payload(ids) || jsonb_build_object('cutoff', desk_cutoff(), 'next', case when cardinality(ids) = size then (select jsonb_build_object('at', b.created_at, 'id', b.id) from bills b where b.id = ids[size]) end);
end $$;

create function public.app_bill_history(staff uuid, target uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform desk_enter(staff);
 if not exists(select 1 from desk_visible_bills() b where b.id = target) then raise exception 'Bill not found' using errcode = 'P0002'; end if;
 return jsonb_build_object('audit', coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where a.bill_id = target), '[]'),
  'people', coalesce((select jsonb_object_agg(p.id, p.full_name) from profiles p where p.id in (select a.actor_id from audit_events a where a.bill_id = target)), '{}'));
end $$;
create index if not exists audit_events_bill on audit_events(bill_id);

-- The administrator's activity log, newest first.
create function public.app_activity(staff uuid, after jsonb default null, page_size integer default 100) returns jsonb
language plpgsql security definer set search_path = public as $$ begin
 perform desk_enter(staff);
 if public.current_role() is distinct from 'super_admin' then raise exception 'Super admin role required' using errcode = '42501'; end if;
 return jsonb_build_object('audit', coalesce((select jsonb_agg(a order by a.created_at desc, a.id desc) from (select * from audit_events e
  where after is null or (e.created_at, e.id) < ((after->>'at')::timestamptz, (after->>'id')::uuid) order by e.created_at desc, e.id desc limit least(greatest(page_size, 1), 500)) a), '[]'));
end $$;
create index if not exists audit_events_latest on audit_events(created_at desc, id desc);

-- Where one bill's PDF is, if this person may open it. Before, the whole workspace was read to decide.
-- An advisor opens their own bills, plus the ones they are assigned to cancel; a cashier and head office
-- only see submitted ones.
create function public.app_bill_file(staff uuid, target uuid) returns jsonb
language plpgsql security definer set search_path = public as $$ declare me profiles; begin
 perform desk_enter(staff);
 select * into me from profiles where id = staff;
 return (select jsonb_build_object('storage_path', u.storage_path, 'page_from', b.page_from, 'page_to', b.page_to)
  from desk_visible_bills() b join uploads u on u.id = b.upload_id
  where b.id = target and (u.confirmed_at is not null or not (me.role = 'cashier' or (me.role = 'accounts_head' and me.branch_id is null)))
   and (me.role not in ('service_advisor','accessories','counter_sale','service_advisor_bp') or b.uploaded_by = me.id
    or (((me.role = 'accessories' and me.can_cancel_accessories) or (me.role = 'counter_sale' and me.can_cancel_counter_sale)) and bill_cancel_by(b.id) = me.role)));
end $$;

-- The full workspace stays for screens opened before this change, and now uses the same rule.
create or replace function public.desk_snapshot() returns jsonb language sql stable security definer set search_path = public as $$
 with visible as materialized (select * from desk_visible_bills()) select jsonb_build_object('as_of',now(),
 'bills',coalesce((select jsonb_agg(to_jsonb(b)||jsonb_build_object('settlement',(select to_jsonb(s) from settlement_cases s where s.id=b.settlement_id),
 'group',(select to_jsonb(g) from bill_groups g where g.id=b.group_id),
 'cancel_by',case when public.current_role() in ('team_leader','bp_team_leader','accessories','counter_sale') then bill_cancel_by(b.id) end,
 'replaced_by',(select jsonb_build_object('id',r.id,'reference',r.invoice_reference) from bills r where r.replaces_bill_id=b.id and r.cancelled_at is null order by r.created_at desc limit 1),
 'replaces',(select jsonb_build_object('id',o.id,'reference',o.invoice_reference,'cancelled',o.cancelled_at is not null) from bills o where o.id=b.replaces_bill_id),
 'gate_completed',exists(select 1 from gate_pass_bills gb join gate_passes gp on gp.id=gb.pass_id where gb.bill_id=b.id and gp.status='used'),
 'uploads',jsonb_build_object('original_filename',u.original_filename,'confirmed_at',u.confirmed_at,'file_hash',u.file_hash)) order by b.created_at desc) from visible b join uploads u on u.id=b.upload_id),'[]'),
 'payments',coalesce((select jsonb_agg(p order by p.occurred_at desc) from payments p where bill_id in(select id from visible)),'[]'),
 'audit',coalesce((select jsonb_agg(a order by a.created_at desc) from audit_events a where public.current_role()='super_admin' or bill_id in(select id from visible)),'[]'),
 'staff',coalesce((select jsonb_agg(p) from desk_visible_staff() p),'[]'),
 'branches',coalesce((select jsonb_agg(to_jsonb(br) order by br.name) from branches br),'[]'))
$$;

revoke all on function desk_visible_bills(), desk_visible_staff(), desk_is_old(bills,date), desk_payload(uuid[]), desk_enter(uuid), desk_cutoff(), app_desk_current(uuid), app_desk_older(uuid,jsonb,integer), app_bill_history(uuid,uuid), app_activity(uuid,jsonb,integer), app_bill_file(uuid,uuid) from public, anon, authenticated;
grant execute on function app_desk_current(uuid), app_desk_older(uuid,jsonb,integer), app_bill_history(uuid,uuid), app_activity(uuid,jsonb,integer), app_bill_file(uuid,uuid) to service_role;

notify pgrst, 'reload schema';
commit;
