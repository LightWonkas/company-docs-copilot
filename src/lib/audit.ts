import { queryHash, redactQuery } from "@/lib/answer/redact";
import type { UserSession } from "@/lib/retrieval/session";

export type AuditEntry = {
  query: string;
  retrieved: string[];
  cited?: string[];
  denied?: string[];
  model: string;
  promptVersion: string;
  injectionFlags?: string[];
  /** Null: the run failed after retrieval, so it neither answered nor abstained. */
  abstained: boolean | null;
  citationsInvalid?: number;
  latencyMs?: number;
  costUsd?: number;
};

/**
 * Writes one audit row: ids, scores and flags only, the query redacted and
 * hashed. Throws when the row could not be written: the answer is then neither
 * saved nor confirmed. Streamed text may already be on screen by that point,
 * so the ids also go to the server log as a last trace.
 */
export async function logRagQuery(session: UserSession, entry: AuditEntry): Promise<void> {
  const row = {
    p_channel: session.channel,
    p_query_redacted: redactQuery(entry.query),
    p_query_hash: queryHash(entry.query),
    p_retrieved_chunk_ids: entry.retrieved,
    p_cited_chunk_ids: entry.cited ?? [],
    p_denied_chunk_ids: entry.denied ?? [],
    p_model: entry.model,
    p_prompt_version: entry.promptVersion,
    p_injection_flags: entry.injectionFlags ?? [],
    // The generated types don't know that this argument accepts null.
    p_abstained: entry.abstained as boolean,
    p_citations_invalid: entry.citationsInvalid ?? 0,
    p_latency_ms: entry.latencyMs ?? 0,
    p_cost_usd: entry.costUsd ?? 0,
  };
  let { error } = await session.client.rpc("log_rag_query", row);
  if (error) ({ error } = await session.client.rpc("log_rag_query", row)); // once more: most failures are blips
  if (error) {
    console.error("audit log failed", { userId: session.userId, channel: session.channel, queryHash: row.p_query_hash, retrieved: entry.retrieved });
    throw new Error("audit log failed");
  }
}
