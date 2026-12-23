// Document lifecycle against the real stack: Storage, queue, worker and RLS
// together (pgTAP covers the database part alone).
import { afterAll, describe, expect, it } from "vitest";
import { drainQueue } from "@/lib/ingest/worker";
import { getEmbedder } from "@/lib/embeddings/embedder";
import { consumeQuestionQuota } from "@/lib/quota";
import { serviceClient } from "../../scripts/lib/local";
import { personaSession } from "./helpers";

const db = serviceClient();
const deps = { db, embedder: getEmbedder(), llm: null };
const file = (text: string) => new Blob([`# Test\n\n## Section\n\n${text}\n`], { type: "text/markdown" });
const created: string[] = [];

async function admin() {
  const session = await personaSession("burak");
  const { data } = await session.client.from("profiles").select("org_id").eq("id", session.userId).single();
  return { client: session.client, userId: session.userId, orgId: data!.org_id };
}

/** Same steps as uploadDocument() for a new restricted document. */
async function createRestricted(text: string) {
  const { client, userId, orgId } = await admin();
  const id = crypto.randomUUID();
  created.push(id);
  const path = `${orgId}/${id}/v1/a.md`;
  const steps = [
    await client.from("documents").insert({ id, org_id: orgId, slug: `it-${id}`, title: "Lifecycle test", language: "en", scope: "restricted", status: "pending" }),
    await client.from("document_acl").insert({ document_id: id, principal_id: userId, principal_type: "user" }),
    await client.storage.from("documents").upload(path, file(text)),
    await client.from("documents").update({ storage_path: path }).eq("id", id),
  ];
  for (const { error } of steps) expect(error).toBeNull();
  return { id, orgId, client };
}

async function employeeSees(id: string) {
  const { data } = await (await personaSession("ayse")).client.from("chunks").select("text").eq("document_id", id).eq("kind", "chunk");
  return (data ?? []).map((c) => c.text).join("\n");
}

afterAll(async () => {
  await db.from("documents").delete().in("id", created);
  await drainQueue(deps);
});

describe("document lifecycle", () => {
  it("publishing a new version never shows the restricted one, even if a worker is still on it", async () => {
    const { id, orgId, client } = await createRestricted("SECRET-V1 text.");
    await drainQueue(deps);
    expect(await employeeSees(id)).toBe("");
    const { count } = await db.from("chunks").select("id", { count: "exact", head: true }).eq("document_id", id);
    expect(count).toBeGreaterThan(0);

    const v2 = `${orgId}/${id}/v2-test/a.md`;
    await client.storage.from("documents").upload(v2, file("PUBLIC-V2 text."));
    const { error } = await client.rpc("update_document", {
      p_document_id: id, p_title: "Lifecycle test", p_language: "en", p_scope: "public",
      p_department_id: null as unknown as string, p_team_id: null as unknown as string, p_allow_list: [], p_expected_path: `${orgId}/${id}/v1/a.md`, p_storage_path: v2,
    });
    expect(error).toBeNull();
    expect(await employeeSees(id)).toBe("");

    await drainQueue(deps);
    expect(await employeeSees(id)).toContain("PUBLIC-V2");
    expect(await employeeSees(id)).not.toContain("SECRET-V1");
  });

  it("deleting a document removes all of its files, including ones the admin can't read", async () => {
    const { id, orgId, client } = await createRestricted("To be deleted.");
    await client.storage.from("documents").upload(`${orgId}/${id}/v2-test/b.md`, file("Second version."));
    await client.from("document_acl").delete().eq("document_id", id);

    await client.from("documents").delete().eq("id", id);
    const stats = await drainQueue(deps);
    expect(stats.purged).toContainEqual({ prefix: `${orgId}/${id}`, files: 2 });
    expect(stats.failed).toEqual([]);
    const { data } = await db.storage.from("documents").list(`${orgId}/${id}`);
    expect(data).toEqual([]);
  });
});

describe("question quota", () => {
  it("holds for parallel requests", async () => {
    const session = await personaSession("emre");
    // 20 per minute; 45 at once are too many even if a minute boundary falls in between.
    const waits = await Promise.all(Array.from({ length: 45 }, () => consumeQuestionQuota(session)));
    expect(waits.filter((w) => w === 0).length).toBeLessThanOrEqual(40);
    expect(Math.max(...waits)).toBeGreaterThan(0);
  });
});
