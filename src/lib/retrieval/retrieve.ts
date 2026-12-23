import { getEmbedder, toVectorLiteral, type Embedder } from "@/lib/embeddings/embedder";
import { costUsd } from "@/lib/llm/pricing";
import { getHelperLlm } from "@/lib/llm/provider";
import { foldTurkish } from "@/lib/text/fold";
import { RETRIEVAL, abstainThreshold, fallbackThreshold, selectReranker } from "./config";
import { FusionOnlyReranker, type Reranker, type Reranking } from "./rerank";
import { rewriteQuery, type RewrittenQuery, type Turn } from "./rewrite";
import type { UserSession } from "./session";

export type RetrievedChunk = {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  parentId: string | null;
  headingPath: string[];
  text: string;
  lang: string;
  injectionSuspected: boolean;
  vectorRank: number | null;
  ftsRank: number | null;
  trgmRank: number | null;
  vectorSimilarity: number | null;
  rrfScore: number;
  rerankScore: number | null;
};

export type Retrieval = {
  query: RewrittenQuery;
  /** Everything RLS let through, in fused order (for debug panel and audit). */
  candidates: RetrievedChunk[];
  /** All candidates in reranked order (evals compute recall@20 / nDCG from this). */
  ranked: RetrievedChunk[];
  /** Reranked top-K for the answer model, without quarantined chunks. */
  results: RetrievedChunk[];
  /** Quarantined chunks (injection suspected at ingest) that would have made the top-K. */
  quarantined: RetrievedChunk[];
  /** The reranker that produced the scores: "none" if the configured one failed. */
  reranker: string;
  topScore: number;
  threshold: number;
  /** True when no permitted chunk clears the calibrated threshold. */
  belowThreshold: boolean;
  timingsMs: Record<string, number>;
  /** Helper-model calls (rewrite + listwise rerank). Voyage/Cohere fees are not included. */
  costUsd: number;
};

export type RetrieveOptions = {
  history?: Turn[];
  /** Topical narrowing only (e.g. an LLM-suggested language); never an ACL. */
  documentIds?: string[];
  languages?: ("tr" | "en")[];
  topK?: number;
  embedder?: Embedder;
  reranker?: Reranker;
  /** Ablations: skip the LLM query rewrite even when a key is configured. */
  llmRewrite?: boolean;
};

/**
 * The ONLY retrieval entry point. Every database read goes through the
 * caller's own client (their JWT), so RLS decides what can be found; nothing
 * here can widen access, and it has no ACL parameters.
 */
export async function retrieve(session: UserSession, query: string, opts: RetrieveOptions = {}): Promise<Retrieval> {
  const timings: Record<string, number> = {};
  const time = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      timings[name] = Math.round(performance.now() - t0);
    }
  };

  const llm = getHelperLlm();
  const embedder = opts.embedder ?? getEmbedder();
  const reranker = opts.reranker ?? selectReranker(llm);

  const { rewritten, usage: rewriteUsage } = await time("rewrite", () =>
    rewriteQuery(query, opts.history ?? [], opts.llmRewrite === false ? null : llm),
  );
  const [embedding] = await time("embed", () => embedder.embedQueries([rewritten.standalone_query]));

  const { data, error } = await time("search", async () =>
    session.client.rpc("hybrid_search", {
      p_query_embedding: toVectorLiteral(embedding),
      p_query_tr: rewritten.query_tr,
      p_query_en: rewritten.query_en,
      p_query_folded: foldTurkish(rewritten.standalone_query),
      p_match_count: RETRIEVAL.rerankTopN,
      p_candidates: RETRIEVAL.candidatesPerLeg,
      p_rrf_k: RETRIEVAL.rrfK,
      p_document_ids: opts.documentIds,
      p_languages: opts.languages,
    }),
  );
  if (error) throw new Error(`hybrid_search failed: ${error.message}`);

  const candidates: RetrievedChunk[] = (data ?? []).map((r) => ({
    chunkId: r.chunk_id,
    documentId: r.document_id,
    documentTitle: r.document_title,
    parentId: r.parent_id,
    headingPath: r.heading_path,
    text: r.text,
    lang: r.lang,
    injectionSuspected: r.injection_suspected,
    vectorRank: r.vector_rank,
    ftsRank: r.fts_rank,
    trgmRank: r.trgm_rank,
    vectorSimilarity: r.vector_distance == null ? null : 1 - r.vector_distance,
    rrfScore: r.rrf_score,
    rerankScore: null,
  }));

  const toRerank = candidates.map((c) => ({ id: c.chunkId, title: c.documentTitle, text: c.text, vectorSimilarity: c.vectorSimilarity }));
  let reranking: Reranking;
  let rerankerId = reranker.id;
  let threshold = abstainThreshold(reranker.id);
  try {
    reranking = await time("rerank", () => reranker.rerank(rewritten.standalone_query, toRerank));
  } catch {
    // Reranker outage: degrade to cosine scores rather than fail the request.
    // They need their own threshold; the reranker's would let unrelated chunks
    // through and switch abstention off.
    const fallback = new FusionOnlyReranker();
    reranking = await fallback.rerank(rewritten.standalone_query, toRerank);
    rerankerId = fallback.id;
    threshold = fallbackThreshold();
  }
  const scoreById = new Map(reranking.scores.map((s) => [s.id, s.score]));
  for (const c of candidates) c.rerankScore = scoreById.get(c.chunkId) ?? 0;

  const ranked = [...candidates].sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0) || b.rrfScore - a.rrfScore);
  const topK = opts.topK ?? RETRIEVAL.finalTopK;
  // Quarantined chunks never reach the model, so they must not take a slot or
  // carry the top score past the abstention threshold either.
  const results = ranked.filter((c) => !c.injectionSuspected).slice(0, topK);
  const quarantined = ranked.slice(0, topK).filter((c) => c.injectionSuspected);
  const topScore = results[0]?.rerankScore ?? 0;

  return {
    query: rewritten,
    candidates,
    ranked,
    results,
    quarantined,
    reranker: rerankerId,
    topScore,
    threshold,
    belowThreshold: results.length === 0 || topScore < threshold,
    timingsMs: timings,
    costUsd: llm ? costUsd(llm.model, rewriteUsage) + costUsd(llm.model, reranking.usage) : 0,
  };
}
