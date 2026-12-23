import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";

const PAGE = 100;
// <org_id>/<document_id>: anything shorter would empty a whole org's folder.
const DOCUMENT_PREFIX = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

/**
 * Removes every version of a deleted document from Storage. Runs in the ingest
 * worker with the secret key: admins can't do this themselves, because Storage
 * RLS follows the content ACL (see the content_provenance migration).
 */
export async function purgeDocumentFiles(db: SupabaseClient<Database>, prefix: string): Promise<number> {
  if (!DOCUMENT_PREFIX.test(prefix)) throw new Error("refusing to purge: not a document folder");
  const bucket = db.storage.from("documents");

  const list = async (folder: string) => {
    const entries = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await bucket.list(folder, { limit: PAGE, offset });
      if (error) throw new Error(`purge list failed: ${error.message}`);
      entries.push(...data);
      if (data.length < PAGE) return entries;
    }
  };

  // Layout is <prefix>/v<n>/<file>; list() returns folders with a null id.
  const paths: string[] = [];
  for (const entry of await list(prefix)) {
    if (entry.id) paths.push(`${prefix}/${entry.name}`);
    else for (const file of await list(`${prefix}/${entry.name}`)) paths.push(`${prefix}/${entry.name}/${file.name}`);
  }
  for (let i = 0; i < paths.length; i += PAGE) {
    const batch = paths.slice(i, i + PAGE);
    const { data, error } = await bucket.remove(batch);
    if (error) throw new Error(`purge failed: ${error.message}`);
    // remove() reports files it could not touch by leaving them out, not as an error.
    if (data.length !== batch.length) throw new Error(`purge removed ${data.length} of ${batch.length} files`);
  }
  return paths.length;
}
