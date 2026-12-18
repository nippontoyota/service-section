begin;

-- The one-Team-Leader-per-branch guarantee should really mean "one approver per branch" --
-- a branch can now have extra oversight-only (can_approve=false) Team Leaders alongside it.
drop index if exists public.one_active_team_leader;
create unique index one_active_team_leader on public.profiles (role, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
 where (role = 'team_leader' and active and can_approve);

notify pgrst, 'reload schema';
commit;
