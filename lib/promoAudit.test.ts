import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * The capped promo audit log against a stand-in for the one `RestaurantSetting`
 * row it lives in. What matters here is the log's own arithmetic — the cap, the
 * entry shape, and that neither a corrupt document nor an unreachable
 * collection can turn a logging problem into a failed edit.
 */
const { kv } = vi.hoisted(() => ({
  kv: { value: null as string | null, failRead: false, failWrite: false },
}));

vi.mock("./prisma", () => ({
  prisma: {
    restaurantSetting: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => {
        if (kv.failRead) throw new Error("settings collection unreachable");
        if (where.key !== "promoAuditLog" || kv.value === null) return null;
        return { key: where.key, value: kv.value };
      }),
      upsert: vi.fn(
        async (args: { create: { value: string }; update: { value: string } }) => {
          if (kv.failWrite) throw new Error("settings collection unreachable");
          kv.value =
            kv.value === null ? args.create.value : args.update.value;
          return { key: "promoAuditLog", value: kv.value };
        },
      ),
    },
  },
}));

import { appendPromoAudit, getPromoAuditLog } from "./promoAudit";

const AUDIT_CAP = 200;

beforeEach(() => {
  kv.value = null;
  kv.failRead = false;
  kv.failWrite = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("appendPromoAudit", () => {
  it("stores exactly the entry shape the dashboard renders", async () => {
    await appendPromoAudit({
      action: "created",
      summary: "created AUGUST2026 — 15% off",
      actor: "sess:9f2c",
    });

    const [entry] = await getPromoAuditLog();
    expect(Object.keys(entry).sort()).toEqual([
      "action",
      "actor",
      "at",
      "summary",
    ]);
    expect(entry.action).toBe("created");
    expect(entry.summary).toBe("created AUGUST2026 — 15% off");
    // The actor is the hashed session key the route passes in — never a token.
    expect(entry.actor).toBe("sess:9f2c");
    // `at` is a real ISO instant, stamped by the log itself.
    expect(new Date(entry.at).toISOString()).toBe(entry.at);
  });

  it("keeps the structured old→new pairs an edit carries", async () => {
    await appendPromoAudit({
      action: "edited",
      summary: "AUGUST2026: Percent 10% → 15%",
      changes: [{ label: "Percent", from: "10%", to: "15%" }],
      actor: "sess:9f2c",
    });

    const [entry] = await getPromoAuditLog();
    expect(entry.changes).toEqual([{ label: "Percent", from: "10%", to: "15%" }]);
  });

  it("appends in order and caps the log at 200, evicting the oldest", async () => {
    for (let i = 1; i <= AUDIT_CAP + 1; i++) {
      await appendPromoAudit({
        action: "toggled",
        summary: `entry ${i}`,
        actor: "sess:9f2c",
      });
    }

    const log = await getPromoAuditLog();
    expect(log).toHaveLength(AUDIT_CAP);
    // The 201st entry pushed the very first one out; the rest kept their order.
    expect(log[0].summary).toBe("entry 2");
    expect(log[AUDIT_CAP - 1].summary).toBe(`entry ${AUDIT_CAP + 1}`);
    expect(log.some((e) => e.summary === "entry 1")).toBe(false);
  });

  it("never throws when the log itself cannot be written", async () => {
    // Best-effort by design: the release/edit that triggered this already
    // happened, and losing its log line must not turn into a 500.
    kv.failWrite = true;
    await expect(
      appendPromoAudit({
        action: "released",
        summary: "released GC-7K2M-9XPQ for reuse",
        actor: "sess:9f2c",
      }),
    ).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("starts a fresh log when the stored document is corrupt", async () => {
    kv.value = "{ this is not json";
    await appendPromoAudit({
      action: "deleted",
      summary: "deleted AUGUST2026",
      actor: "sess:9f2c",
    });

    const log = await getPromoAuditLog();
    expect(log).toHaveLength(1);
    expect(log[0].summary).toBe("deleted AUGUST2026");
  });
});

// Security round 2026-12-20: the append used to read through the fail-open
// reader, so ONE failed read made it write `[entry]` over the whole history.
describe("appendPromoAudit — a failed read must not cost the history", () => {
  const entry = { action: "created", summary: "x", actor: "sess:a" } as const;

  it("writes nothing when the stored log cannot be read", async () => {
    await appendPromoAudit({ ...entry, summary: "one" });
    await appendPromoAudit({ ...entry, summary: "two" });
    const before = kv.value;
    expect(JSON.parse(before as string)).toHaveLength(2);

    kv.failRead = true;
    await expect(
      appendPromoAudit({ ...entry, summary: "three" }),
    ).resolves.toBeUndefined();

    expect(kv.value).toBe(before);
    expect(console.error).toHaveBeenCalled();
  });

  it("still replaces a corrupt document with a fresh log", async () => {
    kv.value = "{ this is not json";
    await appendPromoAudit({ ...entry, summary: "fresh" });
    const log = JSON.parse(kv.value as string) as Array<{ summary: string }>;
    expect(log.map((e) => e.summary)).toEqual(["fresh"]);
  });
});

describe("getPromoAuditLog", () => {
  it("reads an empty log when nothing has been written yet", async () => {
    expect(await getPromoAuditLog()).toEqual([]);
  });

  it("fails open on a corrupt or non-array document", async () => {
    for (const corrupt of ["{ this is not json", '{"nope":1}', "null"]) {
      kv.value = corrupt;
      expect(await getPromoAuditLog(), corrupt).toEqual([]);
    }
  });

  it("fails open when the settings collection is unreachable", async () => {
    kv.failRead = true;
    expect(await getPromoAuditLog()).toEqual([]);
    expect(console.error).toHaveBeenCalled();
  });
});
