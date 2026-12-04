-- 202611280002_team_leader.sql added a single global "one active team leader"
-- constraint, before branches existed. The branch expansion
-- (202612030001_branch_expansion.sql) scoped team_leader to one branch, same
-- as cashier/security, but missed updating this index: it still blocked a
-- second branch from having its own active team leader. Re-scope it per
-- branch, treating a null branch_id (the pre-branch-expansion global account)
-- as its own single bucket so existing behaviour for that account is unchanged.
drop index if exists one_active_team_leader;
create unique index one_active_team_leader on profiles(role, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid)) where role='team_leader' and active;
