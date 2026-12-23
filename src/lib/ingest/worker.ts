import { ingestDocument, type IngestDeps, type IngestResult } from "./pipeline";
import { purgeDocumentFiles } from "./purge";

const MAX_ATTEMPTS = 3;

export type DrainStats = {
  processed: IngestResult[];
  purged: { prefix: string; files: number }[];
  failed: { documentId: string; error: string }[];
};

/**
 * Drains the Supabase Queue. A message stays invisible for the visibility
 * timeout while it is processed; on a crash it reappears and is retried, and
 * after MAX_ATTEMPTS it is acked so one bad file can't block the queue.
 */
export async function drainQueue(deps: IngestDeps, opts: { maxMessages?: number } = {}): Promise<DrainStats> {
  const stats: DrainStats = { processed: [], purged: [], failed: [] };
  const limit = opts.maxMessages ?? Infinity;

  while (stats.processed.length + stats.purged.length + stats.failed.length < limit) {
    const { data: messages, error } = await deps.db.rpc("ingest_dequeue", {
      p_visibility_seconds: 300,
      p_qty: 5,
    });
    if (error) throw new Error(`ingest_dequeue: ${error.message}`);
    if (!messages?.length) break;

    for (const msg of messages) {
      const { document_id: documentId, purge_prefix: prefix } = msg.message as { document_id?: string; purge_prefix?: string };
      if (!documentId && !prefix) {
        await deps.db.rpc("ingest_ack", { p_msg_id: msg.msg_id });
        continue;
      }
      try {
        // A deleted document's message carries its Storage folder instead.
        if (prefix) stats.purged.push({ prefix, files: await purgeDocumentFiles(deps.db, prefix) });
        else stats.processed.push(await ingestDocument(documentId!, deps));
        await deps.db.rpc("ingest_ack", { p_msg_id: msg.msg_id });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        stats.failed.push({ documentId: documentId ?? prefix!, error: message });
        // A purge is never given up: its document row is gone, so this message
        // is the only record that files are still waiting to be deleted.
        if (!prefix && msg.read_ct >= MAX_ATTEMPTS) await deps.db.rpc("ingest_ack", { p_msg_id: msg.msg_id });
      }
    }
  }
  return stats;
}
