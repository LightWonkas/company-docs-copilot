import { createHmac, timingSafeEqual } from "node:crypto";

// Signed, expiring token in the "link your account" URL the bot DMs to an
// unmapped Slack user. It proves the Slack identity (team + user) came from a
// Slack-signed request; the app identity comes from the user's own login.

//
// The signature alone doesn't say who opens the link: someone could send their
// own link to a colleague and, if it is confirmed, read the colleague's
// documents from Slack. So the token is also bound to the Slack profile's
// email, and only the app account with that email can use it.

export type LinkClaims = { teamId: string; slackUserId: string; emailTag: string; exp: number };

const TTL_SECONDS = 15 * 60;

function sign(payload: string, secret: string) {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

/** Keyed hash: the token travels in a URL, which must not carry the address itself. */
function emailTag(email: string, secret: string) {
  return sign(`email:${email.trim().toLowerCase()}`, secret);
}

export function createLinkToken(
  slack: { teamId: string; slackUserId: string; email: string },
  secret: string,
  now = Date.now(),
): string {
  const payload = Buffer.from(JSON.stringify({ t: slack.teamId, u: slack.slackUserId, e: emailTag(slack.email, secret), exp: Math.floor(now / 1000) + TTL_SECONDS })).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyLinkToken(token: string, secret: string, now = Date.now()): LinkClaims | null {
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = Buffer.from(sign(payload, secret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const { t, u, e, exp } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { t: string; u: string; e: string; exp: number };
    if (typeof t !== "string" || typeof u !== "string" || typeof e !== "string" || exp * 1000 < now) return null;
    return { teamId: t, slackUserId: u, emailTag: e, exp };
  } catch {
    return null;
  }
}

export function isLinkFor(claims: LinkClaims, email: string, secret: string): boolean {
  const expected = Buffer.from(emailTag(email, secret));
  const actual = Buffer.from(claims.emailTag);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
