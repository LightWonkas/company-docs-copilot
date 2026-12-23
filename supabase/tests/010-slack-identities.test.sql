-- Slack identity links: only from a token the bot signed, only for the app
-- account with the same email.
begin;
select no_plan();
select tests.create_access_fixture();

-- Rolled back at the end, so a configured local secret is untouched.
delete from vault.secrets where name = 'slack_link_secret';
create temp table vault_id as select vault.create_secret('pgtap-link-secret-at-least-32-characters', 'slack_link_secret');

create function pg_temp.b64url(p bytea) returns text language sql as $$ select translate(encode(p, 'base64'), E'+/=\n', '-_') $$;
-- What src/lib/slack/link-token.ts creates, for a Slack user with this email.
create function pg_temp.token(p_slack_user text, p_email text, p_ttl interval default '15 minutes') returns text language sql as $$
  select p || '.' || private.slack_link_signature(p) from (select pg_temp.b64url(convert_to(json_build_object(
    't', 'T1', 'u', p_slack_user, 'e', private.slack_link_signature('email:' || p_email),
    'exp', extract(epoch from now() + p_ttl)::bigint)::text, 'utf8')) p) x
$$;
create temp table tokens as select
  pg_temp.token('U_IST', 'employee_ist@fixture.test') as ist,
  pg_temp.token('U_IST', 'executive@fixture.test') as ist_as_executive,
  pg_temp.token('U_IST', 'employee_ist@fixture.test', '-1 minute') as expired;
grant select on tokens to authenticated;

select tests.authenticate_as('executive');
select is((select public.link_slack_account(ist) from tokens), 'email', 'a link forwarded to someone else cannot be confirmed by them');
select throws_ok($$ insert into public.slack_identities (team_id, slack_user_id) values ('T1', 'U_IST') $$, '42501', null,
  'a user cannot claim a Slack account without a token');
reset role;

select tests.authenticate_as('employee_ist');
select is((select public.link_slack_account(expired) from tokens), 'invalid', 'expired token');
select is((select public.link_slack_account(split_part(ist_as_executive, '.', 1) || '.' || split_part(ist, '.', 2)) from tokens), 'invalid', 'swapped payload');
select is((select public.link_slack_account(split_part(ist, '.', 1)) from tokens), 'invalid', 'missing signature');
select is(public.link_slack_account('.'), 'invalid', 'empty token');
select is(public.link_slack_account(null), 'invalid', 'null token');
select is((select public.link_slack_account(ist) from tokens), 'linked', 'a user links their own Slack account');
select is((select public.link_slack_account(ist) from tokens), 'linked', 'confirming twice is harmless');
select is((select count(*)::int from public.slack_identities), 1, 'they see their link');
reset role;

select tests.authenticate_as('executive');
select is((select count(*)::int from public.slack_identities), 0, 'links are private');
select is((select public.link_slack_account(ist_as_executive) from tokens), 'taken',
  'an already-linked Slack user cannot be re-linked to another account');
select throws_ok($$ select private.slack_link_signature('x') $$, '42501', null, 'users cannot sign tokens themselves');
reset role;

-- Admins manage people but can't turn one account into another.
select tests.authenticate_as('admin');
select throws_ok($$ update public.profiles set email = 'other_executive@fixture.test' where id = tests.get_supabase_uid('employee_ist') $$,
  '42501', null, 'an admin cannot change the email a profile stands for');
select throws_ok($$ update public.profiles set org_id = org_id where id = tests.get_supabase_uid('employee_ist') $$,
  '42501', null, 'nor its org');
reset role;

delete from vault.secrets where name = 'slack_link_secret';
select tests.authenticate_as('employee_ist');
select is((select public.link_slack_account(ist) from tokens), 'invalid', 'without a configured secret nothing can be linked');
reset role;

select * from finish();
rollback;
