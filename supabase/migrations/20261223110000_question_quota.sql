-- Per-user limit on questions. Every question costs model calls, so a signed-in
-- user (or a script holding their token) must not be able to run up the bill.
-- Counted when a question starts: the audit log is written when it ends, which
-- would let parallel requests through.

create table private.question_quota_settings (
  id boolean primary key default true check (id),
  per_minute int not null default 20 check (per_minute > 0),
  per_day int not null default 500 check (per_day > 0)
);
insert into private.question_quota_settings default values;

-- One row per user and window kind, reused when the window rolls over.
create table private.question_usage (
  user_id uuid not null references public.profiles (id) on delete cascade,
  window_kind text not null check (window_kind in ('minute', 'day')),
  window_start timestamptz not null,
  used int not null,
  primary key (user_id, window_kind)
);

-- No policies: only the definer function below reads or writes these.
alter table private.question_quota_settings enable row level security;
alter table private.question_quota_settings force row level security;
alter table private.question_usage enable row level security;
alter table private.question_usage force row level security;
revoke all on private.question_quota_settings, private.question_usage from public, anon, authenticated;

-- Returns 0 when the question may run, otherwise the seconds to wait.
-- Definer because users must not be able to write their own counter. The user
-- comes from the session and the limits from the settings table, so a caller
-- controls neither; calling it directly only spends their own quota.
create function public.consume_question_quota()
returns int
language plpgsql security definer set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_settings private.question_quota_settings;
  v_kind text;
  v_start timestamptz;
  v_used int;
begin
  if v_user is null then
    raise exception 'consume_question_quota requires an authenticated user' using errcode = '42501';
  end if;
  select * into v_settings from private.question_quota_settings;

  -- Minute first: a request it refuses must not count against the day.
  foreach v_kind in array array['minute', 'day'] loop
    v_start := date_trunc(v_kind, now());
    insert into private.question_usage as u (user_id, window_kind, window_start, used)
    values (v_user, v_kind, v_start, 1)
    on conflict (user_id, window_kind) do update
      set used = case when u.window_start = excluded.window_start then u.used + 1 else 1 end,
          window_start = excluded.window_start
    returning u.used into v_used;

    if (v_kind = 'minute' and v_used > v_settings.per_minute) or (v_kind = 'day' and v_used > v_settings.per_day) then
      return greatest(1, ceil(extract(epoch from v_start + ('1 ' || v_kind)::interval - now())))::int;
    end if;
  end loop;
  return 0;
end;
$$;
revoke all on function public.consume_question_quota() from public, anon;
grant execute on function public.consume_question_quota() to authenticated;
