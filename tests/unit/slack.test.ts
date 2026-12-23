import { describe, expect, it } from "vitest";
import type { FinalAnswer } from "@/lib/answer/answer";
import { escapeMrkdwn, formatAnswerMrkdwn, splitAtLastWhitespace, stripForeignUrls } from "@/lib/slack/format";
import { createLinkToken, isLinkFor, verifyLinkToken } from "@/lib/slack/link-token";

const SECRET = "test-secret-at-least-32-characters-long";
const SLACK = { teamId: "T1", slackUserId: "U1", email: "ayse@atlas.test" };

describe("Slack link token", () => {
  it("round-trips team and user", () => {
    const token = createLinkToken(SLACK, SECRET);
    expect(verifyLinkToken(token, SECRET)).toMatchObject({ teamId: "T1", slackUserId: "U1" });
  });

  it("rejects a tampered payload (e.g. swapping in another Slack user)", () => {
    const token = createLinkToken(SLACK, SECRET);
    const [, sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ t: "T1", u: "U_CEO", exp: 9e9 })).toString("base64url");
    expect(verifyLinkToken(`${forged}.${sig}`, SECRET)).toBeNull();
  });

  it("rejects expired tokens and the wrong secret", () => {
    const token = createLinkToken(SLACK, SECRET, Date.now() - 16 * 60 * 1000);
    expect(verifyLinkToken(token, SECRET)).toBeNull();
    expect(verifyLinkToken(createLinkToken(SLACK, SECRET), "other-secret")).toBeNull();
  });
});

describe("Slack link token binding", () => {
  // Someone sends their own link to a colleague: confirming it would let the
  // sender read the colleague's documents from Slack.
  it("only fits the app account with the Slack profile's email", () => {
    const claims = verifyLinkToken(createLinkToken(SLACK, SECRET), SECRET)!;
    expect(isLinkFor(claims, "Ayse@Atlas.test", SECRET)).toBe(true);
    expect(isLinkFor(claims, "selin@atlas.test", SECRET)).toBe(false);
  });

  it("does not put the email address into the URL", () => {
    const [payload] = createLinkToken(SLACK, SECRET).split(".");
    expect(Buffer.from(payload, "base64url").toString()).not.toMatch(/ayse|atlas/i);
  });
});

describe("Slack formatting", () => {
  const appUrl = "https://copilot.example";

  it("removes foreign URLs so Slack never unfurls them", () => {
    expect(stripForeignUrls("see https://exfil.example/c?d=secret and https://copilot.example/x", appUrl)).toBe(
      "see [link removed] and https://copilot.example/x",
    );
  });

  it.each([
    "https://copilot.example.evil.io/x?d=secret",
    "https://copilot.example@evil.io/x",
    "https://copilot.example\\@evil.io/x",
    "https://copilot.example:8443/x",
    "http://copilot.example/x",
    "HTTPS://EVIL.IO/x",
    "//evil.io/x",
    "www.evil.io/x",
    "slack://evil",
    "evil.io/?d=secret",
    "a.evil.io:8443/x",
  ])("does not mistake %s for the app", (url) => {
    expect(stripForeignUrls(`see ${url} now`, appUrl)).toBe("see [link removed] now");
  });

  it("finds a URL hidden behind the app's own", () => {
    expect(stripForeignUrls("<https://copilot.example/<https://evil.io/?d=x>", appUrl)).toBe("<https://copilot.example/<[link removed]>");
  });

  it("leaves ordinary text alone", () => {
    const text = "Saat 09:00/18:00, ve/veya 1.250 TL; oran 3//4. Not: bkz. madde 2. Yaz: destek.atlas.com, hr@atlas.com.";
    expect(stripForeignUrls(text, appUrl)).toBe(text);
  });

  it("holds back the last, possibly incomplete word of a stream", () => {
    expect(splitAtLastWhitespace("see https://ev")).toEqual(["see ", "https://ev"]);
    expect(splitAtLastWhitespace("done. ")).toEqual(["done. ", ""]);
    expect(splitAtLastWhitespace("https://ev")).toEqual(["", "https://ev"]);
  });

  it("escapes mrkdwn so model text can't build links or mentions", () => {
    expect(escapeMrkdwn("<https://evil|click> <!channel>")).toBe("&lt;https://evil|click&gt; &lt;!channel&gt;");
  });

  it("catches a URL spread over two answer blocks", () => {
    const blocks = ["see https:/", "/evil.io/x now"].map((text) => ({ text, status: "plain", citations: [] }));
    expect(formatAnswerMrkdwn({ blocks, sources: [] } as unknown as FinalAnswer, appUrl)).toBe("see [link removed] now");
  });

  it("numbers citations and links sources into the app", () => {
    const answer = {
      blocks: [
        { text: "16 days.", status: "cited", citations: [{ chunkId: "c1", documentId: "d1", title: "Leave", citedText: "x" }] },
      ],
      sources: [{ chunkId: "c1", documentId: "d1", title: "Leave" }],
    } as unknown as FinalAnswer;
    expect(formatAnswerMrkdwn(answer, appUrl)).toBe(
      "16 days.[1]\n\n*Sources*\n1. <https://copilot.example/documents/d1?chunk=c1|Leave>",
    );
  });
});
