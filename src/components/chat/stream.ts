import type { AnswerBlock } from "@/lib/answer/citations";

export type StreamEvent =
  | { type: "status"; stage: string }
  | { type: "delta"; text: string }
  | { type: "error"; message: string }
  | {
      type: "final";
      answer: {
        conversationId: string | null;
        messageId: string | null;
        text: string;
        blocks: AnswerBlock[];
        abstained: boolean;
        model: string;
        costUsd: number;
        latencyMs: number;
      };
    };

/** Same limit as the route's schema (src/app/api/chat/route.ts). */
export const MAX_QUESTION_CHARS = 2000;

export const NETWORK_ERROR = "Network error. Please try again.";
const CUT_OFF = "The answer was cut off. Please try again.";
const FAILED = "Something went wrong. Please try again.";

async function errorMessage(res: Response): Promise<string> {
  if (res.status === 401) return "Your session has expired. Reload the page to sign in again.";
  if (res.status === 400) return `The question is empty or longer than ${MAX_QUESTION_CHARS} characters.`;
  if (res.status === 429) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    return body?.error ?? "Too many questions. Please try again later.";
  }
  return FAILED;
}

/**
 * Reads the NDJSON answer stream. Always ends with exactly one "final" or
 * "error" event, whatever the server does, so the UI can't stay on
 * "Searching…" forever.
 */
export async function readAnswerStream(res: Response, onEvent: (event: StreamEvent) => void): Promise<void> {
  if (!res.ok || !res.body) return onEvent({ type: "error", message: await errorMessage(res) });
  // A redirect to an HTML page (e.g. login) also arrives as "ok".
  if (!res.headers.get("content-type")?.includes("application/x-ndjson")) return onEvent({ type: "error", message: FAILED });

  let done = false;
  const handle = (line: string) => {
    if (!line.trim() || done) return;
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      return; // a line cut off mid-way; the missing "final" is reported below
    }
    done = event.type === "final" || event.type === "error";
    onEvent(event);
  };

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const lines = (buffer + chunk.value).split("\n");
      buffer = lines.pop() ?? "";
      lines.forEach(handle);
    }
  } catch {
    // Connection dropped: fall through to the same check.
  }
  handle(buffer); // the last line may come without a newline
  if (!done) onEvent({ type: "error", message: CUT_OFF });
}
