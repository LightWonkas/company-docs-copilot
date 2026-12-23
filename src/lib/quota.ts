import type { UserSession } from "@/lib/retrieval/session";

/**
 * Spends one question of the caller's quota. Returns 0 when it may run,
 * otherwise the seconds to wait. Called where a request enters (chat, Slack,
 * MCP), not in answerQuestion(), so evals are not limited. Throws if the quota
 * can't be checked: an unmetered question costs money.
 */
export async function consumeQuestionQuota(session: UserSession): Promise<number> {
  const { data, error } = await session.client.rpc("consume_question_quota");
  if (error || typeof data !== "number") throw new Error("question quota check failed");
  return data;
}

export function quotaMessage(waitSeconds: number): string {
  return waitSeconds > 60
    ? "You have reached today's question limit. Please try again tomorrow."
    : `Too many questions in a short time. Please try again in ${waitSeconds} seconds.`;
}
