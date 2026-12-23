-- Nothing of one org can be attached to another org, whoever writes it.
begin;
select no_plan();
select tests.create_access_fixture();

-- "other-org" gets an admin and an employee of its own.
insert into public.profiles (id, org_id, email, full_name, role)
select tests.create_supabase_user(i, i || '@fixture.test'), tests.fixture_id('org', 'other-org'), i || '@fixture.test', i, r::public.app_role
from (values ('other_admin', 'admin'), ('other_employee', 'employee')) t (i, r);
create temp table ids as select
  tests.fixture_id('org', 'other-org') as other_org, tests.fixture_id('department', 'hr') as hr, tests.fixture_id('team', 'sales-ist') as ist,
  tests.fixture_id('role', 'executive') as executive_role, tests.fixture_id('document', 'board') as board,
  (select id from public.documents where slug = 'other_public') as other_doc, tests.doc_path('board') as board_path;
grant select on ids to authenticated;

select tests.authenticate_as('other_admin');
select throws_ok($$ update public.profiles set department_id = (select hr from ids) where email = 'other_employee@fixture.test' $$,
  '23503', null, 'an admin cannot put a user into another org''s department');
-- The trigger looks the team up under the caller's RLS; the key rejects it.
select throws_ok($$ update public.profiles set team_id = (select ist from ids) where email = 'other_employee@fixture.test' $$,
  '23503', null, 'or into another org''s team');
select throws_ok($$ insert into public.teams (org_id, department_id, slug, name) values ((select other_org from ids), (select hr from ids), 'x', 'X') $$,
  '23503', null, 'a team cannot hang under another org''s department');
select throws_ok($$ insert into public.documents (org_id, slug, title, language, scope, department_id)
  values ((select other_org from ids), 'x', 'X', 'en', 'department', (select hr from ids)) $$,
  '23503', null, 'a document cannot be scoped to another org''s department');
select throws_ok($$ insert into public.document_acl (document_id, principal_id, principal_type)
  values ((select other_doc from ids), (select executive_role from ids), 'role') $$,
  '23503', null, 'an allow-list cannot name another org''s role');
select throws_ok($$ update public.documents set storage_path = '11111111-1111-4111-8111-111111111111/' || (select board from ids)::text || '/v1/f.md'
  where id = (select other_doc from ids) $$, '23514', null, 'a document cannot point at a file outside its own folder');
select throws_ok($$ update public.documents set storage_path = org_id::text || '/' || id::text || '/v1/../../x.md'
  where id = (select other_doc from ids) $$, '23514', null, 'nor climb out of it with ..');
select throws_ok($$ update public.documents set storage_path = org_id::text || '/' || id::text || '/%2e%2e/x.md'
  where id = (select other_doc from ids) $$, '23514', null, 'nor with an encoded ..');
reset role;
select is(tests.visible('other_employee'), array['other_public'], 'the other org''s employee still sees only their own org');

-- The keys hold for the secret key (service_role) as well.
set local role service_role;
select throws_ok($$ update public.profiles set department_id = (select hr from ids) where email = 'other_employee@fixture.test' $$,
  null, null, 'even service_role cannot cross orgs');
reset role;

-- Deleting a team or department still only clears that reference.
delete from public.teams where id = (select ist from ids) and not exists (select 1 from public.documents where team_id = (select ist from ids));
delete from public.documents where team_id = (select ist from ids);
select lives_ok($$ delete from public.teams where id = (select ist from ids) $$, 'a team can be deleted');
select is((select array[team_id::text, (org_id is not null)::text] from public.profiles where email = 'employee_ist@fixture.test'),
  array[null, 'true'], 'its members lose the team and keep their org');

select * from finish();
rollback;
