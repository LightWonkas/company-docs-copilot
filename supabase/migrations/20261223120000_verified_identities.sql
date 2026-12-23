-- Slack answers run as the app user a Slack account is linked to, so both the
-- link and that user's identity must be beyond what a client can write.

-- ---------------------------------------------------------------------------
-- 1. Slack links are created only from a token the bot signed.
--
-- Before, RLS let a user insert any (team, Slack user) pair for themselves, so
-- the token was only checked by the web page. Claiming a colleague's Slack id
-- meant their questions ran, and were stored, under the claimer's account.
--
-- The signing secret lives in Vault (name: slack_link_secret, same value as
-- the app's SLACK_LINK_SECRET). Without it nothing can be linked.
-- ---------------------------------------------------------------------------

create extension if not exists supabase_vault with schema vault;

drop policy slack_identities_insert on public.slack_identities;
revoke insert, update on public.slack_identities from authenticated;

create function private.slack_link_signature(p_message text)
returns text
language sql stable security definer set search_path = ''
as $$
  -- base64url without padding, as src/lib/slack/link-token.ts writes it.
  -- Null (so never equal to anything) while no secret is configured.
  select translate(encode(extensions.hmac(p_message, s.decrypted_secret, 'sha256'), 'base64'), '+/=', '-_')
  from vault.decrypted_secrets s
  where s.name = 'slack_link_secret' and length(s.decrypted_secret) >= 32
$$;
revoke all on function private.slack_link_signature(text) from public, anon, authenticated;

-- Definer: the table has no insert policy any more, and callers must not see
-- the secret. The app user comes from the session, the Slack user from the
-- signed token, and the email in both must match: a link forwarded to a
-- colleague can't be confirmed by them.
create function public.link_slack_account(p_token text)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_payload text := split_part(p_token, '.', 1);
  v_signature text;
  v_claims jsonb;
  v_owner uuid;
begin
  if v_user is null then
    raise exception 'link_slack_account requires an authenticated user' using errcode = '42501';
  end if;
  -- Spelled out rather than "is distinct from": a null token and a missing
  -- secret would both be null, and two nulls are not distinct.
  v_signature := private.slack_link_signature(v_payload);
  if p_token is null or v_payload = '' or v_signature is null or split_part(p_token, '.', 2) <> v_signature then
    return 'invalid';
  end if;

  v_claims := convert_from(
    decode(rpad(translate(v_payload, '-_', '+/'), (ceil(length(v_payload) / 4.0) * 4)::int, '='), 'base64'), 'utf8')::jsonb;
  if to_timestamp((v_claims->>'exp')::bigint) < now() then
    return 'invalid';
  end if;
  if (v_claims->>'e') is distinct from
     private.slack_link_signature('email:' || lower(btrim((select u.email from auth.users u where u.id = v_user)))) then
    return 'email';
  end if;

  insert into public.slack_identities (team_id, slack_user_id, user_id)
  values (v_claims->>'t', v_claims->>'u', v_user)
  on conflict (team_id, slack_user_id) do nothing;
  select i.user_id into v_owner from public.slack_identities i
   where i.team_id = v_claims->>'t' and i.slack_user_id = v_claims->>'u';
  return case when v_owner = v_user then 'linked' else 'taken' end;
end;
$$;
revoke all on function public.link_slack_account(text) from public, anon;
grant execute on function public.link_slack_account(text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. profiles.email is a copy of the sign-in address, not a setting.
--
-- The app only ever edits the columns below. id, org_id and email decide who
-- a profile is, so no client may change them, admins included.
-- ---------------------------------------------------------------------------

revoke update on public.profiles from authenticated;
grant update (full_name, role, is_auditor, department_id, team_id) on public.profiles to authenticated;
