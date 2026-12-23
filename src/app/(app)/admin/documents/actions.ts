"use server";

import { createHash, randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { MIME_TYPES, kindFromName } from "@/lib/ingest/extract";
import { requireAdmin } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

export type UploadState = { ok?: string; error?: string };

const MAX_BYTES = 20 * 1024 * 1024;
const optionalId = z
  .string()
  .optional()
  .transform((v) => (v ? v : null))
  .pipe(z.uuid().nullable());

const uploadSchema = z.object({
  title: z.string().trim().min(3).max(200),
  language: z.enum(["tr", "en"]),
  scope: z.enum(["public", "department", "team", "restricted"]),
  departmentId: optionalId,
  teamId: optionalId,
  replaceId: optionalId,
});

const principalSchema = z
  .string()
  .transform((v) => {
    const [type, id] = v.split(":");
    return { type, id };
  })
  .pipe(z.object({ type: z.enum(["user", "role"]), id: z.uuid() }));

function slugify(title: string) {
  return title
    .toLocaleLowerCase("tr-TR")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/**
 * Upload runs entirely on the admin's own JWT: Storage RLS checks the org
 * folder and admin role, documents RLS checks the insert, and DB triggers
 * compute the ACL and enqueue ingestion. No secret key in this path.
 */
export async function uploadDocument(_prev: UploadState, formData: FormData): Promise<UploadState> {
  const admin = await requireAdmin();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a file." };
  if (file.size > MAX_BYTES) return { error: "File is larger than 20 MB." };

  let kind;
  try {
    kind = kindFromName(file.name);
  } catch {
    return { error: "Only PDF, DOCX and Markdown files are supported." };
  }
  const parsed = uploadSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Invalid input" };
  const input = parsed.data;
  const principals = z.array(principalSchema).safeParse(formData.getAll("principals"));
  if (!principals.success) return { error: "Invalid person or role." };
  const allowList = input.scope === "restricted" ? principals.data : [];
  if (input.scope === "department" && !input.departmentId) return { error: "Pick a department." };
  if (input.scope === "team" && !input.teamId) return { error: "Pick a team." };
  if (input.scope === "restricted" && allowList.length === 0) return { error: "Pick at least one person or role." };

  const bytes = new Uint8Array(await file.arrayBuffer());
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const supabase = await createClient();

  const fields = {
    title: input.title,
    language: input.language,
    scope: input.scope,
    department_id: input.scope === "department" ? input.departmentId : null,
    team_id: input.scope === "team" ? input.teamId : null,
  };
  const fileName = file.name.replace(/[^A-Za-z0-9_.-]+/g, "_");
  const store = (path: string) => supabase.storage.from("documents").upload(path, bytes, { contentType: MIME_TYPES[kind], upsert: false });

  if (input.replaceId) {
    const { data: existing } = await supabase
      .from("documents")
      .select("id, version, status, checksum, storage_path, ingested_storage_path")
      .eq("id", input.replaceId)
      .single();
    if (!existing) return { error: "Document to replace not found." };
    // checksum describes the ingested file; while a newer one is pending it
    // says nothing about what the document will contain. After a failure the
    // same file is uploaded again on purpose, to retry.
    const unchanged =
      existing.status === "ready" && existing.checksum === checksum && existing.storage_path === existing.ingested_storage_path;

    let storagePath: string | undefined;
    if (!unchanged) {
      // Random suffix: a retry after a failed update must not hit "already exists".
      storagePath = `${admin.orgId}/${existing.id}/v${existing.version + 1}-${randomUUID().slice(0, 8)}/${fileName}`;
      const upload = await store(storagePath);
      if (upload.error) return { error: `Upload failed: ${upload.error.message}` };
    }
    // File, scope and allow-list change in one transaction. The worker then
    // swaps the chunks atomically; if the audience changed too, the database
    // drops the old version's chunks right away instead of showing them to it.
    const { error } = await supabase.rpc("update_document", {
      p_document_id: existing.id,
      p_title: fields.title,
      p_language: fields.language,
      p_scope: fields.scope,
      // The generated types don't know that these arguments accept null.
      p_department_id: fields.department_id as string,
      p_team_id: fields.team_id as string,
      p_allow_list: allowList,
      p_expected_path: existing.storage_path as string,
      p_storage_path: storagePath,
      p_mime_type: storagePath && MIME_TYPES[kind],
    });
    if (error) return { error: error.message };
    revalidatePath("/admin/documents");
    return { ok: unchanged ? "Same file: title and access updated." : "New version uploaded; ingestion queued." };
  }

  // Row first, file second: if anything fails, deleting the row makes the
  // worker remove whatever reached Storage. Ingestion is queued by the last
  // step, once the file and the allow-list are in place.
  const documentId = randomUUID();
  const storagePath = `${admin.orgId}/${documentId}/v1/${fileName}`;
  const { error: insertError } = await supabase.from("documents").insert({
    id: documentId,
    org_id: admin.orgId,
    slug: `${slugify(input.title)}-${documentId.slice(0, 6)}`,
    owner_id: admin.id,
    mime_type: MIME_TYPES[kind],
    status: "pending",
    ...fields,
  });
  if (insertError) return { error: insertError.message };

  const finish = async () => {
    if (allowList.length) {
      const { error } = await supabase
        .from("document_acl")
        .insert(allowList.map((p) => ({ document_id: documentId, principal_id: p.id, principal_type: p.type })));
      if (error) return `Access list failed: ${error.message}`;
    }
    const upload = await store(storagePath);
    if (upload.error) return `Upload failed: ${upload.error.message}`;
    const { error } = await supabase.from("documents").update({ storage_path: storagePath }).eq("id", documentId);
    return error?.message;
  };
  const failure = await finish();
  if (failure) {
    await supabase.from("documents").delete().eq("id", documentId);
    return { error: failure };
  }

  revalidatePath("/admin/documents");
  return { ok: "Uploaded; ingestion queued." };
}

export async function deleteDocument(formData: FormData) {
  await requireAdmin();
  const id = z.uuid().parse(formData.get("documentId"));
  const supabase = await createClient();
  // Cascades to chunks (and their embeddings) and ACL rows. A trigger queues
  // the document's Storage folder for the worker: admins can't delete files
  // whose content they aren't allowed to read.
  const { error } = await supabase.from("documents").delete().eq("id", id);
  if (error) throw new Error("Deleting the document failed");
  revalidatePath("/admin/documents");
}
