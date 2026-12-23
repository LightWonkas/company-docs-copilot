import type { FinalAnswer } from "@/lib/answer/answer";

// Slack rendering of a validated answer. Slack auto-links and unfurls URLs
// (its servers fetch them), so any URL in model text that isn't our own app is
// removed: a poisoned document must not be able to trigger an exfiltration
// fetch through a link preview.

// What a Slack client may turn into a link: any scheme, scheme-relative
// "//host.tld", bare "www." and bare "host.tld/path". "<" ends a URL, because
// "https://<app>/<https://evil.example>" holds a second one. A bare host
// without a path stays ("write to destek.example.com"): it carries no data.
const REST = String.raw`[^\s()<>\[\]|"]*`;
const URL_LIKE = new RegExp(
  [
    String.raw`[a-z][a-z0-9+.-]*:\/\/${REST}`,
    String.raw`\/\/(?=[\w-]+\.[a-z])${REST}`,
    String.raw`\bwww\.${REST}`,
    String.raw`(?<![\w@.-])(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?[/?#]${REST}`,
  ].join("|"),
  "gi",
);

function isAppUrl(url: string, appOrigin: string): boolean {
  // Compare the parsed origin, not a prefix: "https://app.example.evil.io" and
  // "https://app.example@evil.io" both start with the app's URL. Backslashes
  // are read as "/" by some parsers and not by others.
  if (url.includes("\\") || !URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.origin === appOrigin && !parsed.username && !parsed.password;
}

export function stripForeignUrls(text: string, appUrl: string): string {
  const { origin } = new URL(appUrl);
  return text.replace(URL_LIKE, (url) => (isAppUrl(url, origin) ? url : "[link removed]"));
}

/**
 * Splits streamed text at its last whitespace. The rest may be the first half
 * of a URL, which the filter above can only judge once it is complete.
 */
export function splitAtLastWhitespace(text: string): [ready: string, rest: string] {
  const at = text.search(/\S*$/);
  return [text.slice(0, at), text.slice(at)];
}

/** Escapes Slack mrkdwn control characters so model text can't form links or mentions. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Numbered citations + a Sources list linking into the app (opened under the user's own login). */
export function formatAnswerMrkdwn(answer: FinalAnswer, appUrl: string): string {
  const order = new Map<string, number>();
  let body = "";
  for (const block of answer.blocks) {
    body += block.text;
    for (const c of block.citations) {
      if (!order.has(c.chunkId)) order.set(c.chunkId, order.size + 1);
      body += `[${order.get(c.chunkId)}]`;
    }
  }
  // On the joined text: a URL may span two answer blocks.
  body = escapeMrkdwn(stripForeignUrls(body, appUrl));
  if (order.size === 0) return body;
  const sources = answer.sources
    .filter((s) => order.has(s.chunkId))
    .sort((a, b) => order.get(a.chunkId)! - order.get(b.chunkId)!)
    .map((s) => `${order.get(s.chunkId)}. <${appUrl}/documents/${s.documentId}?chunk=${s.chunkId}|${escapeMrkdwn(s.title)}>`);
  return `${body}\n\n*Sources*\n${sources.join("\n")}`;
}
