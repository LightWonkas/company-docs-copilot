import { Suspense } from "react";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/lib/auth/session";
import { isLinkFor, verifyLinkToken } from "@/lib/slack/link-token";
import { linkSlackAccount } from "./actions";

// Reached from the bot's DM. The user is signed in (proxy enforces it), so
// the app identity is theirs; the Slack identity comes from the signed token.
export default function SlackLinkPage({ searchParams }: PageProps<"/slack/link">) {
  return (
    <main className="flex flex-1 items-center justify-center p-6">
      <Suspense>
        <Confirm searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

const ERRORS: Record<string, string> = {
  invalid: "This link is invalid or has expired. Ask the bot again for a new one.",
  email: "This link belongs to a Slack account with a different email address, so it can't be linked to you. If someone sent it to you, ignore it.",
  taken: "This Slack account is already linked to another user. Ask an administrator to remove the old link.",
};

async function Confirm({ searchParams }: Pick<PageProps<"/slack/link">, "searchParams">) {
  const user = await requireUser();
  const { t, done, error } = await searchParams;
  if (done === "1") return <p className="text-sm">Linked. You can ask questions in Slack now.</p>;
  if (typeof error === "string" && ERRORS[error]) return <p className="max-w-md text-sm text-destructive">{ERRORS[error]}</p>;
  const secret = process.env.SLACK_LINK_SECRET;
  const claims = typeof t === "string" && secret ? verifyLinkToken(t, secret) : null;
  if (!secret || !claims) return <p className="text-sm text-destructive">{ERRORS.invalid}</p>;
  if (!isLinkFor(claims, user.email, secret)) return <p className="max-w-md text-sm text-destructive">{ERRORS.email}</p>;
  return (
    <form action={linkSlackAccount} className="flex max-w-md flex-col gap-3 rounded-lg border p-6 text-sm">
      <p>
        Link Slack user <code>{claims.slackUserId}</code> to <strong>{user.fullName}</strong>? The bot will then answer
        you from exactly the documents you can read here. Only continue if you asked the bot for this link yourself.
      </p>
      <input type="hidden" name="t" value={t as string} />
      <Button type="submit">Link account</Button>
    </form>
  );
}
