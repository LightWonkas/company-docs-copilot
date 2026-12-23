import { NextResponse, after, type NextRequest } from "next/server";
import { z } from "zod";
import { answerQuestion, type AnswerEvent } from "@/lib/answer/answer";
import { consumeQuestionQuota, quotaMessage } from "@/lib/quota";
import { NotAuthenticatedError, userSessionFromClient } from "@/lib/retrieval/session";
import { createClient } from "@/lib/supabase/server";

export const maxDuration = 60;

const Body = z.object({
  question: z.string().trim().min(1).max(2000),
  conversationId: z.uuid().nullish(),
});

// Streams NDJSON events: status -> delta* -> final. Runs entirely on the
// caller's JWT (cookie session); there is no other identity in this route.
export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid request" }, { status: 400 });

  let session;
  try {
    session = await userSessionFromClient(await createClient(), "web");
  } catch (err) {
    if (err instanceof NotAuthenticatedError) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    throw err;
  }
  const wait = await consumeQuestionQuota(session);
  if (wait > 0) return NextResponse.json({ error: quotaMessage(wait) }, { status: 429, headers: { "retry-after": String(wait) } });

  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  // Writes fail once the reader has left. That must not end the run: the
  // answer still has to be saved and audited.
  const send = (event: AnswerEvent | { type: "error"; message: string }) =>
    void writer.write(encoder.encode(`${JSON.stringify(event)}\n`)).catch(() => undefined);

  const run = answerQuestion(session, { question: parsed.data.question, conversationId: parsed.data.conversationId }, send)
    // No internals (or document text) in client-facing errors.
    .catch(() => send({ type: "error", message: "Something went wrong while answering. Please try again." }))
    .then(() => writer.close())
    .catch(() => undefined);
  // Keeps the function alive until the run ends, even if the client disconnects.
  after(run);

  return new Response(readable, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
  });
}
