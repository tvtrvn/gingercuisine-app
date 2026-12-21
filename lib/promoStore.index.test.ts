import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Security round 2026-12-20. The unique index on `PromoCode.code` only exists
 * after a manual `prisma db push`. Without it the P2002 guards never fire and
 * a double "create DIRECT10" makes two rows — after which switching one off
 * does not switch the code off. The create paths must refuse instead.
 *
 * Prisma is the boundary and is mocked; the real reply shape is pinned against
 * a real MongoDB in `promoStore.test.ts`.
 */
const { db } = vi.hoisted(() => ({
  db: {
    indexes: [] as Array<Record<string, unknown>>,
    listIndexesThrows: false,
    listIndexesCalls: 0,
    created: 0,
  },
}));

vi.mock("./prisma", () => ({
  prisma: {
    $runCommandRaw: vi.fn(async (command: Record<string, unknown>) => {
      if (command.listIndexes !== "PromoCode") {
        throw new Error(`unexpected command ${JSON.stringify(command)}`);
      }
      db.listIndexesCalls += 1;
      if (db.listIndexesThrows) throw new Error("ns does not exist");
      return { cursor: { firstBatch: db.indexes }, ok: 1 };
    }),
    promoCode: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        db.created += 1;
        return { id: "p1", ...data };
      }),
    },
  },
}));

const ID_INDEX = { v: 2, key: { _id: 1 }, name: "_id_" };
const CODE_UNIQUE = {
  v: 2,
  key: { code: 1 },
  name: "PromoCode_code_key",
  unique: true,
};

/** A fresh module per test: the "index seen" memo lives at module scope. */
async function loadStore() {
  vi.resetModules();
  return import("./promoStore");
}

beforeEach(() => {
  db.indexes = [ID_INDEX, CODE_UNIQUE];
  db.listIndexesThrows = false;
  db.listIndexesCalls = 0;
  db.created = 0;
});

describe("create paths refuse to run without the unique index on code", () => {
  const missing: Array<[string, Array<Record<string, unknown>>]> = [
    ["no index on code at all", [ID_INDEX]],
    [
      "an index on code that is not unique",
      [ID_INDEX, { v: 2, key: { code: 1 }, name: "code_1" }],
    ],
    [
      "a unique index on code PLUS another field",
      [ID_INDEX, { v: 2, key: { code: 1, kind: 1 }, name: "x", unique: true }],
    ],
  ];

  for (const [label, indexes] of missing) {
    it(`createSeasonalPromo rejects and writes nothing: ${label}`, async () => {
      db.indexes = indexes;
      const { createSeasonalPromo } = await loadStore();
      await expect(
        createSeasonalPromo({ code: "DIRECT10", percent: 10 }),
      ).rejects.toThrow(/unique index/i);
      expect(db.created).toBe(0);
    });

    it(`generateSingleUsePromo rejects and writes nothing: ${label}`, async () => {
      db.indexes = indexes;
      const { generateSingleUsePromo } = await loadStore();
      await expect(generateSingleUsePromo({ percent: 10 })).rejects.toThrow(
        /unique index/i,
      );
      expect(db.created).toBe(0);
    });
  }

  it("rejects when the collection does not exist yet (listIndexes throws)", async () => {
    db.listIndexesThrows = true;
    const { createSeasonalPromo } = await loadStore();
    await expect(
      createSeasonalPromo({ code: "DIRECT10", percent: 10 }),
    ).rejects.toThrow();
    expect(db.created).toBe(0);
  });

  it("creates when the index is there, and checks it once per instance", async () => {
    const { createSeasonalPromo, generateSingleUsePromo } = await loadStore();
    await createSeasonalPromo({ code: "DIRECT10", percent: 10 });
    await generateSingleUsePromo({ percent: 10 });
    await createSeasonalPromo({ code: "DIRECT20", percent: 20 });
    expect(db.created).toBe(3);
    expect(db.listIndexesCalls).toBe(1);
  });

  it("re-checks after a failure, so `prisma db push` heals a live instance", async () => {
    db.indexes = [ID_INDEX];
    const { createSeasonalPromo } = await loadStore();
    await expect(
      createSeasonalPromo({ code: "DIRECT10", percent: 10 }),
    ).rejects.toThrow(/unique index/i);

    db.indexes = [ID_INDEX, CODE_UNIQUE];
    await createSeasonalPromo({ code: "DIRECT10", percent: 10 });
    expect(db.created).toBe(1);
    expect(db.listIndexesCalls).toBe(2);
  });
});
