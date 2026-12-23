import { describe, expect, it } from "vitest";
import { readAnswerStream, type StreamEvent } from "@/components/chat/stream";

const FINAL = { type: "final", answer: { text: "16 days." } };

function ndjson(parts: string[], init: ResponseInit & { fail?: boolean } = {}) {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      if (!init.fail) c.close();
    },
    pull(c) {
      if (init.fail) c.error(new Error("connection reset"));
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8" }, ...init });
}

async function read(res: Response) {
  const events: StreamEvent[] = [];
  await readAnswerStream(res, (e) => events.push(e));
  return events;
}
const message = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "error" ? [e.message] : []));

describe("readAnswerStream", () => {
  it("handles events split across network chunks", async () => {
    const line = `${JSON.stringify({ type: "delta", text: "ığü" })}\n${JSON.stringify(FINAL)}\n`;
    expect((await read(ndjson([line.slice(0, 20), line.slice(20)]))).map((e) => e.type)).toEqual(["delta", "final"]);
  });

  it("reads a last line without a newline", async () => {
    expect((await read(ndjson([JSON.stringify(FINAL)]))).map((e) => e.type)).toEqual(["final"]);
  });

  it.each([
    ["ends early", ndjson([`${JSON.stringify({ type: "delta", text: "16" })}\n`])],
    ["ends inside a line", ndjson([JSON.stringify(FINAL).slice(0, 30)])],
    ["breaks", ndjson([`${JSON.stringify({ type: "status", stage: "retrieving" })}\n`], { fail: true })],
  ])("reports an error when the stream %s, instead of waiting forever", async (_name, res) => {
    const events = await read(res);
    expect(message(events)).toHaveLength(1);
    expect(events.at(-1)!.type).toBe("error");
  });

  it.each([
    [400, /longer than 2000/],
    [401, /session has expired/],
    [500, /went wrong/],
  ])("explains HTTP %i", async (status, text) => {
    expect(message(await read(Response.json({ error: "x" }, { status })))[0]).toMatch(text);
  });

  it("shows the server's wait message on 429", async () => {
    expect(message(await read(Response.json({ error: "Wait 12 seconds." }, { status: 429 })))).toEqual(["Wait 12 seconds."]);
  });

  it("does not take an HTML page (followed redirect) for an answer", async () => {
    expect(message(await read(new Response("<html>login</html>", { headers: { "content-type": "text/html" } })))).toHaveLength(1);
  });
});
