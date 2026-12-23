import type { webApi } from "@slack/bolt";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnswerEvent } from "@/lib/answer/answer";
import { handleQuestion } from "@/lib/slack/app";

const mocks = vi.hoisted(() => ({ answer: vi.fn(), session: vi.fn(), quota: vi.fn(), release: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/answer/answer", () => ({ answerQuestion: mocks.answer }));
vi.mock("@/lib/slack/identity", () => ({ sessionForSlackUser: mocks.session }));
vi.mock("@/lib/quota", async (orig) => ({ ...(await orig<typeof import("@/lib/quota")>()), consumeQuestionQuota: mocks.quota }));

const FINAL = { abstained: false, text: "", blocks: [], sources: [{ chunkId: "c1", documentId: "d1", title: "Leave [1](x)" }] };

function setup(over: { isDm?: boolean; email?: string } = {}) {
  const chat = {
    startStream: vi.fn().mockResolvedValue({ ts: "1.1" }),
    appendStream: vi.fn().mockResolvedValue({}),
    stopStream: vi.fn().mockResolvedValue({}),
  };
  const client = {
    chat,
    agents: { sessions: { setStatus: vi.fn().mockResolvedValue({}) } },
    users: { info: vi.fn().mockResolvedValue({ user: { profile: { email: over.email } } }) },
  } as unknown as webApi.WebClient;
  const reply = vi.fn().mockResolvedValue({});
  const run = () =>
    handleQuestion({ client, teamId: "T1", slackUserId: "U1", question: "izin?", channel: "D1", threadTs: "1.0", isDm: over.isDm ?? true, reply });
  const shown = () => chat.appendStream.mock.calls.map((c) => c[0].markdown_text).join("");
  return { chat, reply, run, shown };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mocks.session.mockReset().mockResolvedValue({ session: {}, release: mocks.release });
  mocks.quota.mockReset().mockResolvedValue(0);
  mocks.release.mockReset().mockResolvedValue(undefined);
  mocks.answer.mockReset();
  vi.stubEnv("APP_URL", "https://copilot.example");
  vi.stubEnv("SLACK_LINK_SECRET", "test-secret-at-least-32-characters-long");
});

describe("Slack DM stream", () => {
  it("removes a foreign URL even when it arrives in pieces across flushes", async () => {
    const { chat, run, shown } = setup();
    mocks.answer.mockImplementation(async (_s, _i, emit: (e: AnswerEvent) => void) => {
      const filler = "word ".repeat(45); // > 200 chars: forces a flush
      for (const text of [`${filler}https://ev`, "il.io/c?", `d=secret ${filler}`, "bye"]) {
        emit({ type: "delta", text });
        await new Promise((r) => setTimeout(r, 1));
      }
      return FINAL;
    });
    await run();
    expect(chat.appendStream.mock.calls.length).toBeGreaterThan(1);
    expect(shown()).toContain("[link removed]");
    expect(shown()).not.toMatch(/https:|evil|il\.io|secret/);
    expect(shown().endsWith("bye")).toBe(true);
    expect(chat.stopStream).toHaveBeenCalledTimes(1);
  });

  it("closes the message and tells the user when answering fails", async () => {
    const { chat, reply, run } = setup();
    mocks.answer.mockRejectedValue(new Error("model down"));
    await run();
    expect(chat.stopStream).toHaveBeenCalledWith({ channel: "D1", ts: "1.1" });
    expect(reply).toHaveBeenCalledWith(expect.stringMatching(/went wrong/));
    expect(mocks.release).toHaveBeenCalled();
  });

  it("does the same when Slack rejects a flush", async () => {
    const { chat, reply, run } = setup();
    chat.appendStream.mockRejectedValue(new Error("ratelimited"));
    mocks.answer.mockImplementation(async (_s, _i, emit: (e: AnswerEvent) => void) => {
      emit({ type: "delta", text: "word ".repeat(50) });
      await new Promise((r) => setTimeout(r, 5));
      return FINAL;
    });
    await run();
    expect(chat.stopStream).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith(expect.stringMatching(/went wrong/));
  });
});

describe("Slack question handling", () => {
  it("replies in channels too when the session can't be created", async () => {
    const { reply, run } = setup({ isDm: false });
    mocks.session.mockRejectedValue(new Error("auth down"));
    await run();
    expect(reply).toHaveBeenCalledWith(expect.stringMatching(/went wrong/));
  });

  it("stops at the quota before any model call", async () => {
    const { reply, run } = setup();
    mocks.quota.mockResolvedValue(12);
    await run();
    expect(mocks.answer).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("12 seconds"));
    expect(mocks.release).toHaveBeenCalled();
  });

  it("sends an unmapped user a link only if their Slack email is known", async () => {
    mocks.session.mockResolvedValue(null);
    const known = setup({ email: "ayse@atlas.test" });
    await known.run();
    expect(known.reply).toHaveBeenCalledWith(expect.stringContaining("https://copilot.example/slack/link?t="));
    const unknown = setup();
    await unknown.run();
    expect(unknown.reply).toHaveBeenCalledWith(expect.not.stringContaining("/slack/link"));
  });
});
