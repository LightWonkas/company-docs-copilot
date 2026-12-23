import { describe, expect, it, vi } from "vitest";
import { purgeDocumentFiles } from "@/lib/ingest/purge";

const PREFIX = "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

describe("purgeDocumentFiles", () => {
  // The prefix decides what gets deleted with the secret key.
  it.each(["", "/", PREFIX.split("/")[0], `${PREFIX.split("/")[0]}/`, `${PREFIX}/..`, `${PREFIX}/v1`])("refuses %j", async (prefix) => {
    const from = vi.fn();
    await expect(purgeDocumentFiles({ storage: { from } } as never, prefix)).rejects.toThrow("refusing");
    expect(from).not.toHaveBeenCalled();
  });

  it("fails (and so is retried) when Storage silently removes fewer files", async () => {
    const list = vi.fn(async (folder: string) => ({ data: folder === PREFIX ? [{ id: null, name: "v1" }] : [{ id: "1", name: "a.md" }], error: null }));
    const remove = vi.fn().mockResolvedValue({ data: [], error: null });
    await expect(purgeDocumentFiles({ storage: { from: () => ({ list, remove }) } } as never, PREFIX)).rejects.toThrow("0 of 1");
    expect(remove).toHaveBeenCalledWith([`${PREFIX}/v1/a.md`]);
  });
});
