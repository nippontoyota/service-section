begin;

-- These were created without a revoke, so Supabase's defaults left them callable with the
-- public API key. The upload and bill-group ones trust the staff id they are given, which
-- let a caller act as any staff member whose id they knew. The app only calls the database
-- with the server key, and triggers do not need an execute grant to fire.
do $$ declare f text; begin
 foreach f in array array[
  'public.app_confirm_upload_before_duplicate_check(uuid,uuid,jsonb,jsonb,boolean,jsonb)',
  'public.app_confirm_upload_before_optional_tokens(uuid,uuid,jsonb,jsonb,boolean,jsonb)',
  'public.app_confirm_upload_before_tl(uuid,uuid,jsonb,jsonb,boolean,jsonb)',
  'public.app_bill_group_check_complete(uuid)',
  'public.app_bill_group_declare(uuid,uuid,boolean,text[],integer)',
  'public.app_bill_group_release(uuid,uuid,text)',
  'public.link_bill_customer()',
  'public.log_bill_field_edit()',
  'public.recompute_bill_fields()',
  'public.require_full_bill_payment()',
  'public.touch_updated_at()'
 ] loop
  execute format('revoke all on function %s from public, anon, authenticated', f);
  execute format('grant execute on function %s to service_role', f);
 end loop;
end $$;

commit;
