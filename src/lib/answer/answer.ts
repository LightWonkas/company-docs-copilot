import type Anthropic from "@anthropic-ai/sdk";
import { logRagQuery } from "@/lib/audit";
import { usageOf, type UsageCost } from "@/lib/llm/anthropic";
import { stripReasoning, type LocalLlmClient } from "@/lib/llm/local";
import { costUsd } from "@/lib/llm/pricing";
import { getLlm, isLocalClient } from "@/lib/llm/provider";
import { retrieve } from "@/lib/retrieval/retrieve";
import type { Turn } from "@/lib/retrieval/rewrite";
import type { UserSession } from "@/lib/retrieval/session";
import { foldTurkish } from "@/lib/text/fold";
import { abstentionText } from "./abstain";
import { ABSTAIN_TAG, isModelAbstention, validateAnswer, type AnswerBlock, type ResponseTextBlock } from "./citations";
import { LOCAL_PROMPT_VERSION, buildLocalAnswerRequest, normalizeAbstention, parseCitationMarkers, streamingDisplay } from "./local";
import { PROMPT_VERSION, buildAnswerRequest, toSearchResults, type SentSearchResult } from "./prompt";

export type Source = { chunkId: string; documentId: string; title: string };

export type FinalAnswer = {
  conversationId: string | null;
  messageId: string | null;
  text: string;
  blocks: AnswerBlock[];
  sources: Source[];
  abstained: boolean;
  abstainReason: "below_threshold" | "model" | "refusal" | null;
  citationsInvalid: number;
  model: string;
  promptVersion: string;
  latencyMs: number;
  /** Answer call plus the helper calls of retrieval. */
  costUsd: number;
  retrieval: {
    topScore: number;
    threshold: number;
    reranker: string;
    retrievedChunkIds: string[];
    rankedChunkIds: string[];
    /** Chunks actually sent to the answer model (after quarantine). */
    contextChunkIds: string[];
    quarantined: number;
  };
};

export type AnswerEvent =
  | { type: "status"; stage: "retrieving" | "generating" }
  | { type: "delta"; text: string }
  | { type: "final"; answer: FinalAnswer };

export type AnswerInput = {
  question: string;
  conversationId?: string | null;
  /** Evals set false: nothing is written to conversations/messages. */
  persist?: boolean;
  history?: Turn[];
};

function answerEffort(): "low" | "medium" | "high" {
  const e = process.env.ANSWER_EFFORT;
  return e === "low" || e === "high" ? e : "medium";
}

/** Without any LLM configured: quote the best-matching sentences of the top chunk. */
function extractiveAnswer(question: string, sent: SentSearchResult[]): AnswerBlock[] {
  const terms = new Set(foldTurkish(question).split(/\W+/).filter((t) => t.length > 3));
  const top = sent[0];
  const scored = top.blocks
    .map((text, i) => ({ text, i, score: foldTurkish(text).split(/\W+/).filter((w) => terms.has(w)).length }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 2)
    .sort((a, b) => a.i - b.i);
  return scored.map((b) => ({
    text: b.text,
    status: "cited" as const,
    citations: [{ chunkId: top.chunkId, documentId: top.documentId, title: top.title, citedText: b.text }],
  }));
}

/** Emits text deltas but holds back a possible "<abstain/>" so it never flashes in the UI. */
function deltaEmitter(emit: (event: AnswerEvent) => void) {
  let buffered = "";
  return (delta: string) => {
    buffered += delta;
    if (!ABSTAIN_TAG.startsWith(buffered.trimStart().slice(0, ABSTAIN_TAG.length))) {
      emit({ type: "delta", text: buffered });
      buffered = "";
    }
  };
}

type GenerateArgs = {
  model: string;
  question: string;
  sent: SentSearchResult[];
  history: Turn[];
  emit: (event: AnswerEvent) => void;
};

/** textBlocks null = the model refused. */
type Generation = { textBlocks: ResponseTextBlock[] | null; usage: UsageCost };

/** Claude: native citations on search_result blocks. */
async function generateAnthropic(client: Anthropic, args: GenerateArgs): Promise<Generation> {
  const params = buildAnswerRequest({ model: args.model, question: args.question, results: args.sent, history: args.history, effort: answerEffort() });
  const stream = client.beta.messages.stream(params);
  stream.on("text", deltaEmitter(args.emit));
  const message = await stream.finalMessage();
  const usage = usageOf(message.usage as unknown as Anthropic.Usage);
  if (message.stop_reason === "refusal") return { textBlocks: null, usage };
  // Only text blocks carry answer text/citations (thinking and fallback
  // markers are skipped).
  const textBlocks = message.content.flatMap((b) =>
    b.type === "text" ? [{ type: "text", text: b.text, citations: b.citations as unknown as Record<string, unknown>[] | null }] : [],
  );
  return { textBlocks, usage };
}

/** Local model: quoted citation markers, parsed into the native block shape. */
async function generateLocal(client: LocalLlmClient, args: GenerateArgs): Promise<Generation> {
  const onText = deltaEmitter(args.emit);
  let raw = "";
  let shown = "";
  // Append-only: Slack keeps every streamed chunk, so nothing shown may later change.
  const show = (display: string) => {
    if (display.length > shown.length && display.startsWith(shown)) {
      onText(display.slice(shown.length));
      shown = display;
    }
  };
  const { text, usage } = await client.stream(
    buildLocalAnswerRequest({ model: args.model, question: args.question, results: args.sent, history: args.history }),
    (delta) => {
      raw += delta;
      // Without an opening tag, reasoning is indistinguishable from the answer until "</think>".
      if (client.reasoning && !raw.includes("</think>")) return;
      show(streamingDisplay(stripReasoning(raw)));
    },
  );
  const textBlocks = parseCitationMarkers(normalizeAbstention(stripReasoning(text)), args.sent);
  // Whatever streaming held back (a trailing partial tag, or all of it).
  show(textBlocks.map((b) => b.text).join(""));
  return { textBlocks, usage };
}

export async function answerQuestion(
  session: UserSession,
  input: AnswerInput,
  onEvent: (event: AnswerEvent) => void = () => {},
): Promise<FinalAnswer> {
  // The reader may be gone (closed tab, dropped connection). The run still
  // finishes, so what was already shown gets saved and audited.
  let listening = true;
  const emit = (event: AnswerEvent) => {
    if (!listening) return;
    try {
      onEvent(event);
    } catch {
      listening = false;
    }
  };
  const started = performance.now();
  const persist = input.persist ?? true;
  const db = session.client;

  let conversationId = input.conversationId ?? null;
  let history = input.history ?? [];
  if (persist && conversationId) {
    const { data } = await db
      .from("messages")
      .select("role, content")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: false })
      .limit(6);
    history = (data ?? []).reverse().map((m) => ({ role: m.role as Turn["role"], text: m.content }));
  }

  emit({ type: "status", stage: "retrieving" });
  const retrieval = await retrieve(session, input.question, { history });
  const lang = retrieval.query.lang;
  // Already without quarantined chunks: those never reach the model.
  const context = retrieval.results;
  const permitted = new Set(retrieval.candidates.map((c) => c.chunkId));
  const sent = toSearchResults(context);

  const retrievedChunkIds = retrieval.candidates.map((c) => c.chunkId);
  let blocks: AnswerBlock[] = [];
  let abstainReason: FinalAnswer["abstainReason"] = null;
  let invalid = 0;
  let denied: string[] = [];
  let usage: UsageCost | null = null;
  const llm = getLlm();
  const local = llm !== null && isLocalClient(llm.client);
  const model = llm ? llm.models.answer : "offline-extractive";
  const promptVersion = local ? LOCAL_PROMPT_VERSION : PROMPT_VERSION;
  const auditBase = {
    query: input.question,
    retrieved: retrievedChunkIds,
    model,
    promptVersion,
    injectionFlags: retrieval.quarantined.map(() => "quarantined_chunk"),
  };

  if (retrieval.belowThreshold || context.length === 0) {
    abstainReason = "below_threshold";
  } else if (!llm) {
    blocks = extractiveAnswer(input.question, sent);
  } else {
    emit({ type: "status", stage: "generating" });
    const args: GenerateArgs = { model, question: retrieval.query.standalone_query, sent, history, emit };
    let generation: Generation;
    try {
      generation = isLocalClient(llm.client) ? await generateLocal(llm.client, args) : await generateAnthropic(llm.client, args);
    } catch (err) {
      // Part of the answer may already have been streamed: record the access.
      await logRagQuery(session, { ...auditBase, abstained: null, latencyMs: Math.round(performance.now() - started), costUsd: retrieval.costUsd });
      throw err;
    }
    usage = generation.usage;
    if (generation.textBlocks === null) {
      abstainReason = "refusal";
    } else {
      // Same deterministic validation for both providers.
      const validation = validateAnswer(generation.textBlocks, sent, permitted);
      invalid = validation.invalid;
      denied = validation.deniedChunkIds;
      // A local model that wrote only markers (or nothing) has not answered.
      const empty = local && !validation.blocks.some((b) => b.text.trim());
      if (isModelAbstention(validation.blocks) || empty) abstainReason = "model";
      else blocks = validation.blocks;
    }
  }

  if (abstainReason) blocks = [{ text: abstentionText(input.question, lang), status: "plain", citations: [] }];

  const sources = new Map<string, Source>();
  for (const b of blocks) for (const c of b.citations) sources.set(c.chunkId, { chunkId: c.chunkId, documentId: c.documentId, title: c.title });
  const text = blocks.map((b) => b.text).join("");
  const latencyMs = Math.round(performance.now() - started);
  const cost = costUsd(model, usage) + retrieval.costUsd;

  // Before the answer is saved or sent as final: without an audit row it is neither.
  await logRagQuery(session, {
    ...auditBase,
    cited: [...sources.keys()],
    denied,
    abstained: abstainReason !== null,
    citationsInvalid: invalid,
    latencyMs,
    costUsd: cost,
  });

  let messageId: string | null = null;
  if (persist) {
    if (!conversationId) {
      const { data: profile } = await db.from("profiles").select("org_id").eq("id", session.userId).single();
      const { data: conv } = await db
        .from("conversations")
        .insert({ org_id: profile!.org_id, title: input.question.slice(0, 80), channel: session.channel === "eval" ? "web" : session.channel })
        .select("id")
        .single();
      conversationId = conv?.id ?? null;
    } else {
      await db.from("conversations").update({ updated_at: new Date().toISOString() }).eq("id", conversationId);
    }
    if (conversationId) {
      await db.from("messages").insert({ conversation_id: conversationId, role: "user", content: input.question });
      const { data: saved } = await db
        .from("messages")
        .insert({
          conversation_id: conversationId,
          role: "assistant",
          content: text,
          blocks,
          cited_chunk_ids: [...sources.keys()],
          retrieved_chunk_ids: retrievedChunkIds,
          abstained: abstainReason !== null,
          abstain_reason: abstainReason,
          citations_invalid: invalid,
          prompt_version: promptVersion,
          model,
          latency_ms: latencyMs,
          cost_usd: cost,
        })
        .select("id")
        .single();
      messageId = saved?.id ?? null;
    }
  }

  const answer: FinalAnswer = {
    conversationId,
    messageId,
    text,
    blocks,
    sources: [...sources.values()],
    abstained: abstainReason !== null,
    abstainReason,
    citationsInvalid: invalid,
    model,
    promptVersion,
    latencyMs,
    costUsd: cost,
    retrieval: {
      topScore: retrieval.topScore,
      threshold: retrieval.threshold,
      reranker: retrieval.reranker,
      retrievedChunkIds,
      rankedChunkIds: retrieval.ranked.map((c) => c.chunkId),
      contextChunkIds: context.map((c) => c.chunkId),
      quarantined: retrieval.quarantined.length,
    },
  };
  emit({ type: "final", answer });
  return answer;
}
