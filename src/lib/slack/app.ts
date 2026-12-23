import "server-only";
import { App, type webApi } from "@slack/bolt";
import { VercelReceiver } from "@vercel/slack-bolt";
import { answerQuestion } from "@/lib/answer/answer";
import { getServerEnv } from "@/lib/env";
import { consumeQuestionQuota, quotaMessage } from "@/lib/quota";
import type { UserSession } from "@/lib/retrieval/session";
import { formatAnswerMrkdwn, splitAtLastWhitespace, stripForeignUrls } from "./format";
import { sessionForSlackUser } from "./identity";
import { createLinkToken } from "./link-token";

const MAX_QUESTION_CHARS = 2000; // same as the web chat

type Reply = (text: string) => Promise<unknown>;

/**
 * One handler for /ask, @mentions and DMs. Answers are private to the asker:
 * the answer reflects the ASKER's permissions, so posting it where others can
 * read it would leak documents to channel members who lack access. Channels
 * and slash commands get ephemeral replies; only DMs are streamed.
 */
export async function handleQuestion(args: {
  client: webApi.WebClient;
  teamId: string;
  slackUserId: string;
  question: string;
  channel: string;
  threadTs?: string;
  isDm: boolean;
  reply: Reply;
}) {
  try {
    await answerInSlack(args);
  } catch (err) {
    // Name only: messages may quote the question or document text.
    console.error("slack question failed", err instanceof Error ? err.name : "unknown");
    await args.reply("Something went wrong while answering. Please try again.");
  }
}

/** The link the unmapped user must open, bound to their own Slack email (see link-token.ts). */
async function linkPrompt(client: webApi.WebClient, teamId: string, slackUserId: string, appUrl: string): Promise<string> {
  const secret = process.env.SLACK_LINK_SECRET;
  if (!secret) return "Account linking is not configured.";
  const profile = await client.users.info({ user: slackUserId }).catch(() => null);
  const email = profile?.user?.is_email_confirmed === false ? undefined : profile?.user?.profile?.email;
  if (!email) return "I can't read your Slack email address, so I can't link your account. Ask an administrator to grant the app `users:read.email`.";
  const token = createLinkToken({ teamId, slackUserId, email }, secret);
  return `Link your Slack account first: <${appUrl}/slack/link?t=${token}|sign in to Company Docs Copilot> (link valid 15 minutes).`;
}

async function answerInSlack(args: Parameters<typeof handleQuestion>[0]) {
  const appUrl = getServerEnv().APP_URL;
  const question = args.question.replace(/<@[A-Z0-9]+>/g, "").trim();
  if (!question) return args.reply("Ask me a question, e.g. `/ask Yıllık izin hakkım kaç gün?`");
  if (question.length > MAX_QUESTION_CHARS) return args.reply(`Please keep questions under ${MAX_QUESTION_CHARS} characters.`);

  const bridge = await sessionForSlackUser(args.teamId, args.slackUserId);
  if (!bridge) return args.reply(await linkPrompt(args.client, args.teamId, args.slackUserId, appUrl));

  try {
    const wait = await consumeQuestionQuota(bridge.session);
    if (wait > 0) return await args.reply(quotaMessage(wait));

    if (args.threadTs) {
      await args.client.agents.sessions
        .setStatus({ channel_id: args.channel, thread_ts: args.threadTs, status: "Searching your documents…" })
        .catch(() => undefined); // status is cosmetic
    }

    if (!args.isDm) {
      const answer = await answerQuestion(bridge.session, { question });
      return await args.reply(formatAnswerMrkdwn(answer, appUrl));
    }
    await streamToDm({ client: args.client, channel: args.channel, threadTs: args.threadTs ?? "", appUrl, session: bridge.session, question });
  } finally {
    await bridge.release();
  }
}

/** DM: stream the answer as it is written, then append validated sources. */
async function streamToDm(args: {
  client: webApi.WebClient;
  channel: string;
  threadTs: string;
  appUrl: string;
  session: UserSession;
  question: string;
}) {
  const { client, channel, appUrl } = args;
  const started = await client.chat.startStream({ channel, thread_ts: args.threadTs });
  const ts = started.ts!;
  let pending = "";
  let lastFlush = Date.now();
  const flush = async (last = false) => {
    // Only whole words: a URL cut in two would pass the filter as two harmless halves.
    const [ready, rest] = last ? [pending, ""] : splitAtLastWhitespace(pending);
    if (!ready) return;
    pending = rest;
    lastFlush = Date.now();
    await client.chat.appendStream({ channel, ts, markdown_text: stripForeignUrls(ready, appUrl) });
  };
  try {
    // Batch deltas (~200 chars / 500 ms) to stay within Slack rate limits;
    // appends are chained so they arrive in order. A failure is kept for
    // later: rejecting while the answer still streams would be unhandled.
    let chain: Promise<void> = Promise.resolve();
    let failure: unknown;
    const answer = await answerQuestion(args.session, { question: args.question }, (e) => {
      if (e.type !== "delta") return;
      pending += e.text;
      if (pending.length > 200 || Date.now() - lastFlush > 500) {
        chain = chain.then(() => flush()).catch((err) => void (failure ??= err));
      }
    });
    await chain;
    if (failure) throw failure;
    await flush(true);
    const sources = answer.sources.map(
      (s, i) => `${i + 1}. [${s.title.replace(/[[\]]/g, "")}](${appUrl}/documents/${s.documentId}?chunk=${s.chunkId})`,
    );
    await client.chat.stopStream({
      channel,
      ts,
      markdown_text: answer.abstained ? answer.text : sources.length ? `\n\n**Sources**\n${sources.join("\n")}` : "",
    });
  } catch (err) {
    // Close the message, or Slack shows it as still being written.
    await client.chat.stopStream({ channel, ts }).catch(() => undefined);
    throw err;
  }
}

let instance: { app: App; receiver: VercelReceiver } | undefined;

export function slackApp() {
  if (instance) return instance;
  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  const token = process.env.SLACK_BOT_TOKEN;
  if (!signingSecret || !token) throw new Error("Slack is not configured");

  // VercelReceiver verifies the Slack request signature before any handler runs.
  const receiver = new VercelReceiver({ signingSecret });
  const app = new App({ token, signingSecret, receiver, deferInitialization: true });

  app.command("/ask", async ({ ack, command, respond, client }) => {
    await ack();
    await handleQuestion({
      client,
      teamId: command.team_id,
      slackUserId: command.user_id,
      question: command.text,
      channel: command.channel_id,
      isDm: false,
      reply: (text) => respond({ response_type: "ephemeral", text }),
    });
  });

  app.event("app_mention", async ({ event, client, context }) => {
    if (!event.user) return;
    const user = event.user;
    await handleQuestion({
      client,
      teamId: context.teamId ?? "",
      slackUserId: user,
      question: event.text,
      channel: event.channel,
      threadTs: event.thread_ts ?? event.ts,
      isDm: false,
      reply: (text) => client.chat.postEphemeral({ channel: event.channel, user, thread_ts: event.thread_ts ?? event.ts, text }),
    });
  });

  app.message(async ({ message, client, context }) => {
    if (message.channel_type !== "im" || message.subtype || !("user" in message) || !message.user) return;
    const user = message.user;
    await handleQuestion({
      client,
      teamId: context.teamId ?? "",
      slackUserId: user,
      question: "text" in message ? (message.text ?? "") : "",
      channel: message.channel,
      threadTs: message.thread_ts ?? message.ts,
      isDm: true,
      reply: (text) =>
        // No previews: Slack would fetch any link the URL filter missed.
        client.chat.postMessage({
          channel: message.channel,
          thread_ts: message.thread_ts ?? message.ts,
          text,
          unfurl_links: false,
          unfurl_media: false,
        }),
    });
  });

  instance = { app, receiver };
  return instance;
}
