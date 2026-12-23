-- Closes two ways restricted text could reach the wrong reader, and gives
-- document deletion a path that really removes the files.
--
--   1. Chunks remember which file they came from. A new audience only ever
--      applies to chunks of the current file; chunks of a replaced file are
--      dropped instead of being re-stamped.
--   2. Departments, teams and allow-list principals must belong to the same
--      org as the row that names them, and a document can only point at a
--      file in its own Storage folder.
--   3. Deleting a document queues its Storage folder for the worker to purge.

-- ---------------------------------------------------------------------------
-- 1. Content provenance
-- ---------------------------------------------------------------------------

-- The file the current chunks were extracted from. Differs from storage_path
-- between a new upload and its ingestion (and stays different if that fails).
alter table public.documents add column ingested_storage_path text;

-- Before this column a pending or failed document's chunks can't be traced to
-- a file, so it stays null there: their next ACL change drops them.
update public.documents set ingested_storage_path = storage_path where status = 'ready';

create or replace function private.documents_restamp_chunks()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if new.storage_path is distinct from new.ingested_storage_path then
    -- The chunks hold a previous version's text. The new audience was chosen
    -- for the new file, not for that text ("restricted" replaced by "public"
    -- would publish the restricted version until ingestion finishes).
    delete from public.chunks where document_id = new.id;
  else
    update public.chunks
       set allowed_principals = new.allowed_principals
     where document_id = new.id;
  end if;
  return null;
end;
$$;

-- The worker says which file it read. If the document moved on to another
-- file (or was deleted) meanwhile, its text must not be stamped with the
-- current ACL: nothing is written and null is returned. The newer upload has
-- its own queue message.
drop function public.replace_document_chunks(uuid, text, jsonb, text[]);
create function public.replace_document_chunks(
  p_document_id uuid,
  p_storage_path text,
  p_checksum text,
  p_sections jsonb,
  p_injection_flags text[]
)
returns int
language plpgsql security invoker set search_path = ''
as $$
declare
  s jsonb;
  c jsonb;
  v_section_id uuid;
  v_count int := 0;
begin
  -- Row lock: a concurrent re-upload or ACL change waits for this transaction
  -- (or this one sees its result), so the check can't go stale.
  perform 1 from public.documents d
    where d.id = p_document_id and d.storage_path = p_storage_path
    for update;
  if not found then
    return null;
  end if;

  delete from public.chunks where document_id = p_document_id;

  for s in select * from jsonb_array_elements(p_sections) loop
    insert into public.chunks (document_id, org_id, kind, ordinal, heading_path, text, lang, tokens)
    values (p_document_id, '00000000-0000-0000-0000-000000000000', 'section', (s->>'ordinal')::int,
            array(select jsonb_array_elements_text(s->'heading_path')),
            s->>'text', s->>'lang', (s->>'tokens')::int)
    returning id into v_section_id;

    for c in select * from jsonb_array_elements(s->'chunks') loop
      insert into public.chunks (
        document_id, org_id, kind, parent_id, ordinal, heading_path, text, context, lang,
        tokens, embedding, text_folded, injection_suspected)
      values (
        p_document_id, '00000000-0000-0000-0000-000000000000', 'chunk', v_section_id,
        (c->>'ordinal')::int, array(select jsonb_array_elements_text(s->'heading_path')),
        c->>'text', c->>'context', s->>'lang', (c->>'tokens')::int,
        (c->>'embedding')::extensions.vector, c->>'text_folded',
        coalesce((c->>'injection_suspected')::boolean, false));
      v_count := v_count + 1;
    end loop;
  end loop;

  -- org_id/allowed_principals above are placeholders: chunks_before_write
  -- overwrites them from the document.
  update public.documents
     set status = 'ready', checksum = p_checksum, error = null,
         injection_flags = coalesce(p_injection_flags, '{}'),
         chunk_count = v_count, ingested_at = now(),
         ingested_storage_path = p_storage_path
   where id = p_document_id;
  return v_count;
end;
$$;
revoke all on function public.replace_document_chunks(uuid, text, text, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.replace_document_chunks(uuid, text, text, jsonb, text[]) to service_role;

-- One transaction for "new version" and "new audience", so the file, scope and
-- allow-list always change together. Invoker: the admin's own RLS decides
-- whether any of these writes is allowed. p_storage_path null = keep the file.
-- p_expected_path is the file the caller made the decision about: if someone
-- else uploaded another version meanwhile, "make it public" must not hit that.
create function public.update_document(
  p_document_id uuid,
  p_title text,
  p_language text,
  p_scope public.doc_scope,
  p_department_id uuid,
  p_team_id uuid,
  p_allow_list jsonb,
  p_expected_path text,
  p_storage_path text default null,
  p_mime_type text default null
)
returns void
language plpgsql security invoker set search_path = ''
as $$
begin
  if p_scope = 'restricted' and jsonb_array_length(coalesce(p_allow_list, '[]')) = 0 then
    raise exception 'a restricted document needs at least one person or role' using errcode = '22023';
  end if;

  update public.documents d
     set title = p_title,
         scope = p_scope,
         department_id = p_department_id,
         team_id = p_team_id,
         version = d.version + (p_storage_path is not null)::int,
         storage_path = coalesce(p_storage_path, d.storage_path),
         mime_type = coalesce(p_mime_type, d.mime_type),
         -- Stemming depends on the language, so changing it needs a re-ingest too.
         status = case when p_storage_path is not null or p_language <> d.language
                       then 'pending'::public.doc_status else d.status end,
         language = p_language
   where d.id = p_document_id and d.storage_path is not distinct from p_expected_path;
  if not found then
    raise exception 'the document was changed or removed by someone else, or you may not manage it' using errcode = '42501';
  end if;

  -- Only the difference is written: an unchanged allow-list must not look like
  -- an ACL change. Leaving 'restricted' clears it, so an old list can't come
  -- back to life the next time the document is restricted.
  delete from public.document_acl a
   where a.document_id = p_document_id
     and (p_scope <> 'restricted' or not exists (
       select 1 from jsonb_array_elements(p_allow_list) e where (e->>'id')::uuid = a.principal_id));
  if p_scope = 'restricted' then
    insert into public.document_acl (document_id, principal_id, principal_type)
    select p_document_id, (e->>'id')::uuid, (e->>'type')::public.principal_type
      from jsonb_array_elements(p_allow_list) e
    on conflict do nothing;
  end if;
end;
$$;
revoke all on function public.update_document(uuid, text, text, public.doc_scope, uuid, uuid, jsonb, text, text, text) from public, anon;
grant execute on function public.update_document(uuid, text, text, public.doc_scope, uuid, uuid, jsonb, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Tenant integrity
--
-- An org's admin may set department_id on their own users. Without this, a
-- department id from another org became a membership there. Composite foreign
-- keys rather than a trigger: they also hold for the secret key and for later
-- changes on the referenced side.
-- ---------------------------------------------------------------------------

alter table public.departments add constraint departments_id_org_key unique (id, org_id);
alter table public.teams add constraint teams_id_org_key unique (id, org_id);

alter table public.teams
  drop constraint teams_department_id_fkey,
  add constraint teams_department_id_fkey
    foreign key (department_id, org_id) references public.departments (id, org_id) on delete cascade;
alter table public.profiles
  drop constraint profiles_department_id_fkey,
  add constraint profiles_department_id_fkey
    foreign key (department_id, org_id) references public.departments (id, org_id) on delete set null (department_id),
  drop constraint profiles_team_id_fkey,
  add constraint profiles_team_id_fkey
    foreign key (team_id, org_id) references public.teams (id, org_id) on delete set null (team_id);
alter table public.documents
  drop constraint documents_department_id_fkey,
  add constraint documents_department_id_fkey
    foreign key (department_id, org_id) references public.departments (id, org_id) on delete restrict,
  drop constraint documents_team_id_fkey,
  add constraint documents_team_id_fkey
    foreign key (team_id, org_id) references public.teams (id, org_id) on delete restrict;

-- The worker downloads storage_path with the secret key and readers of the
-- document may download it too, so a path into another document's folder would
-- hand over that file. Strict characters: the path becomes part of a URL, where
-- '..' (or '%2e%2e') would climb out of the folder.
alter table public.documents add constraint documents_storage_path_own_folder check (
  storage_path is null
  or (starts_with(storage_path, org_id::text || '/' || id::text || '/')
      and substr(storage_path, 75) ~ '^v[0-9]+[a-z0-9-]*/[A-Za-z0-9._-]*[A-Za-z0-9_-][A-Za-z0-9._-]*$')
);

-- principal_id points at either profiles or roles, so no foreign key can check
-- it. Invoker is enough: an admin sees every profile and role of their own org.
create function private.document_acl_before_write()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
declare
  v_org uuid;
begin
  select d.org_id into v_org from public.documents d where d.id = new.document_id;
  if not exists (
    select 1 from public.profiles p
     where new.principal_type = 'user' and p.id = new.principal_id and p.org_id = v_org
    union all
    select 1 from public.roles r
     where new.principal_type = 'role' and r.id = new.principal_id and r.org_id = v_org
  ) then
    raise exception 'allow-list principal does not belong to the document''s org' using errcode = '23503';
  end if;
  return new;
end;
$$;
revoke all on function private.document_acl_before_write() from public, anon, authenticated;

create trigger document_acl_before_write before insert or update on public.document_acl
  for each row execute function private.document_acl_before_write();

-- ---------------------------------------------------------------------------
-- 3. File purge
--
-- Admins can't delete files with their own JWT: Storage only deletes objects
-- the caller can select, and the select policy follows the content ACL of a
-- document row that is gone by then. Widening that policy would let admins
-- download restricted files, so the worker (secret key) does it.
-- ---------------------------------------------------------------------------

create function private.enqueue_purge()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  perform pgmq.send('ingest', jsonb_build_object('purge_prefix', old.org_id::text || '/' || old.id::text));
  return null;
end;
$$;
revoke all on function private.enqueue_purge() from public, anon, authenticated;

create trigger documents_enqueue_purge after delete on public.documents
  for each row execute function private.enqueue_purge();
