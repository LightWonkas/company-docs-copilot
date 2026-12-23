"use server";

import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { createClient } from "@/lib/supabase/server";

// The database verifies the token (signature, expiry, matching email) and is
// the only way to create a link; the page's own check is just for the message.
export async function linkSlackAccount(formData: FormData) {
  await requireUser();
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("link_slack_account", { p_token: String(formData.get("t") ?? "") });
  if (error) throw new Error("Linking failed");
  redirect(data === "linked" ? "/slack/link?done=1" : `/slack/link?error=${data}`);
}
