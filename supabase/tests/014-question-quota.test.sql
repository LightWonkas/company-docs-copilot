-- Per-user question quota: enforced by the database, not adjustable by users.
begin;
select no_plan();
select tests.create_access_fixture();
update private.question_quota_settings set per_minute = 2, per_day = 3;

select tests.authenticate_as('employee_ist');
select is(public.consume_question_quota(), 0, '1st question runs');
select is(public.consume_question_quota(), 0, '2nd question runs');
select ok(public.consume_question_quota() between 1 and 60, '3rd in the same minute must wait');
select throws_ok($$ update private.question_usage set used = 0 $$, '42501', null, 'users cannot reset their counter');
select throws_ok($$ update private.question_quota_settings set per_minute = 999 $$, '42501', null, 'users cannot raise the limit');
reset role;

select is((select used from private.question_usage where user_id = tests.get_supabase_uid('employee_ist') and window_kind = 'day'), 2,
  'a question refused by the minute limit does not use up the day');

select tests.authenticate_as('lead_eu');
select is(public.consume_question_quota(), 0, 'another user has their own quota');
reset role;

-- Next minute: the minute counter restarts, the daily one goes on.
update private.question_usage set window_start = window_start - interval '1 minute' where window_kind = 'minute';
select tests.authenticate_as('employee_ist');
select is(public.consume_question_quota(), 0, 'the next minute allows questions again');
select ok(public.consume_question_quota() > 0, 'until the daily limit is reached');
reset role;

select tests.clear_authentication();
select throws_ok($$ select public.consume_question_quota() $$, '42501', null, 'anon has no quota');
reset role;

select * from finish();
rollback;
