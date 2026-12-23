-- A new audience must never apply to a previous file's text.
begin;
select no_plan();
select tests.create_access_fixture();

-- Give a fixture document an ingested file, as the worker leaves it.
create function pg_temp.ingest(p_slug text, p_text text) returns int language sql as $$
  select public.replace_document_chunks(tests.fixture_id('document', p_slug), tests.doc_path(p_slug), 'sha',
    jsonb_build_array(jsonb_build_object('ordinal', 0, 'heading_path', '[]'::jsonb, 'text', 'chunk:' || p_text, 'lang', 'en', 'tokens', 1,
      'chunks', jsonb_build_array(jsonb_build_object('ordinal', 0, 'text', 'chunk:' || p_text, 'tokens', 1, 'text_folded', p_text, 'embedding', null)))), '{}')
$$;
create function pg_temp.path(p_slug text, p_version text) returns text language sql as $$
  select org_id::text || '/' || id::text || '/' || p_version || '/f.md' from public.documents where id = tests.fixture_id('document', p_slug)
$$;
update public.documents set storage_path = pg_temp.path(slug, 'v1')
  where org_id = tests.fixture_id('org', 'fixture-org') and slug in ('board', 'hr_named', 'public');
select is(pg_temp.ingest('board', 'board_v1') + pg_temp.ingest('hr_named', 'hr_v1') + pg_temp.ingest('public', 'public_v1'), 3, 'three documents ingested');

-- restricted -> public together with a new file.
select tests.authenticate_as('admin');
select lives_ok($$ select public.update_document(tests.fixture_id('document', 'board'), 'Board', 'en', 'public', null, null, '[]',
  pg_temp.path('board', 'v1'), p_storage_path => pg_temp.path('board', 'v2')) $$, 'admin publishes a new version of a restricted document');
reset role;
select ok(not ('board_v1' = any(tests.visible('employee_hr'))), 'the restricted version is not published while the new file is pending');
select is((select count(*)::int from public.chunks where document_id = tests.fixture_id('document', 'board')), 0,
  'the previous version''s chunks are gone, not re-stamped');
select is((select array[status::text, version::text] from public.documents where id = tests.fixture_id('document', 'board')),
  array['pending', '2'], 'the new version is queued');
update public.documents set status = 'failed' where id = tests.fixture_id('document', 'board');
select ok(not ('board_v1' = any(tests.visible('employee_hr'))), 'still nothing if ingestion of the new file fails');

-- A worker that read v1 before the replacement must not write it back.
select is(public.replace_document_chunks(tests.fixture_id('document', 'board'), pg_temp.path('board', 'v1'), 'sha', '[]', '{}'), null,
  'a result for a replaced file is refused');
select is(pg_temp.ingest('board', 'board_v2'), 1, 'the current file is accepted');
select ok('board_v2' = any(tests.visible('employee_hr')), 'the new public version is visible once ingested');

-- restricted -> restricted with a new file and other people.
select tests.authenticate_as('admin');
select public.update_document(tests.fixture_id('document', 'hr_named'), 'HR', 'en', 'restricted', null, null,
  jsonb_build_array(jsonb_build_object('type', 'user', 'id', tests.get_supabase_uid('lead_eu'))),
  pg_temp.path('hr_named', 'v1'), p_storage_path => pg_temp.path('hr_named', 'v2'));
reset role;
select ok(not ('hr_v1' = any(tests.visible('lead_eu'))), 'a new allow-list for a new file does not open the old text');

-- Same file, new audience: chunks are re-stamped at once, nothing is lost.
select tests.authenticate_as('admin');
select public.update_document(tests.fixture_id('document', 'public'), 'Public', 'en', 'restricted', null, null,
  jsonb_build_array(jsonb_build_object('type', 'user', 'id', tests.get_supabase_uid('head_hr'))),
  pg_temp.path('public', 'v1'));
reset role;
select ok('public_v1' = any(tests.visible('head_hr')), 'same file: the new audience reads it immediately');
select ok(not ('public_v1' = any(tests.visible('employee_ist'))), 'same file: everyone else loses it immediately');
select is((select status::text from public.documents where id = tests.fixture_id('document', 'public')), 'ready',
  'an audience change alone does not re-ingest');

-- An unchanged allow-list is not an ACL change; the previous version stays up.
select tests.authenticate_as('admin');
select public.update_document(tests.fixture_id('document', 'public'), 'Public', 'en', 'restricted', null, null,
  jsonb_build_array(jsonb_build_object('type', 'user', 'id', tests.get_supabase_uid('head_hr'))),
  pg_temp.path('public', 'v1'), p_storage_path => pg_temp.path('public', 'v2'));
reset role;
select ok('public_v1' = any(tests.visible('head_hr')), 'same audience: readers keep the old version until the new one is ready');

-- "Publish this" was decided about v1; someone uploaded v2 since.
select tests.authenticate_as('admin');
select throws_ok($$ select public.update_document(tests.fixture_id('document', 'public'), 'Public', 'en', 'public', null, null, '[]',
  pg_temp.path('public', 'v1')) $$, '42501', null, 'an audience change based on an outdated version is refused');
reset role;

-- Leaving 'restricted' clears the allow-list.
select tests.authenticate_as('admin');
select public.update_document(tests.fixture_id('document', 'public'), 'Public', 'en', 'public', null, null, '[]',
  pg_temp.path('public', 'v2'));
reset role;
select is((select count(*)::int from public.document_acl where document_id = tests.fixture_id('document', 'public')), 0,
  'no old allow-list is left behind');

select tests.authenticate_as('admin');
select throws_ok($$ select public.update_document(tests.fixture_id('document', 'public'), 'P', 'en', 'restricted', null, null, '[]', pg_temp.path('public', 'v2')) $$,
  '22023', null, 'restricted needs at least one principal');
reset role;
select tests.authenticate_as('lead_eu');
select throws_ok($$ select public.update_document(tests.fixture_id('document', 'team_eu'), 'P', 'en', 'public', null, null, '[]', null) $$,
  '42501', null, 'non-admins cannot use update_document');
reset role;

-- Deleting a document queues its files for the worker.
select tests.authenticate_as('admin');
delete from public.documents where id = tests.fixture_id('document', 'admin_grant');
reset role;
select ok(exists (select 1 from pgmq.q_ingest where message->>'purge_prefix' like tests.fixture_id('org', 'fixture-org')::text || '/%'),
  'deleting a document queues a purge of its Storage folder');

select * from finish();
rollback;
