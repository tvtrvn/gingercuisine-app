/**
 * Security round V1 (executor): hostile interleavings on the REAL e2e database.
 * Rows E5 / C2 / I1(D). Database guard copied from promoStore.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

function envValue(source: string, key: string): string | undefined {
  const match = source.match(new RegExp(`^${key}\\s*=\\s*(.*)$`, "m"));
  if (!match) return undefined;
  const value = match[1].trim().replace(/^["']|["']$/g, "");
  return value.length > 0 ? value : undefined;
}

function testDatabaseUrl(): string {
  let dotEnvLocal = "";
  try {
    dotEnvLocal = readFileSync(path.join(process.cwd(), ".env.local"), "utf8");
  } catch {
    // Fall through: the environment may still carry the URL.
  }
  const url =
    process.env.TEST_DATABASE_URL || envValue(dotEnvLocal, "TEST_DATABASE_URL");
  if (!url) {
    throw new Error("TEST_DATABASE_URL is not set; refusing to run.");
  }
  if (url === envValue(dotEnvLocal, "DATABASE_URL")) {
    throw new Error(
      "TEST_DATABASE_URL equals DATABASE_URL — refusing to run destructive tests against the production database.",
    );
  }
  return url;
}

process.env.DATABASE_URL = testDatabaseUrl();

const { prisma } = await import("./prisma");
const {
  claimSingleUse,
  releaseSingleUseByClaimToken,
  releaseSingleUseByOrderCode,
  releaseSingleUseById,
  stampRedeemedOrderCode,
  findPromoByCode,
} = await import("./promoStore");

const RUN_PREFIX = `ZZH${randomBytes(3).toString("hex").toUpperCase()}`;
let n = 0;
const tok = () => randomBytes(16).toString("hex");

async function seed(burned?: { token: string; order: string }): Promise<string> {
  n += 1;
  const code = `${RUN_PREFIX}${String(n).padStart(4, "0")}`;
  const at = new Date();
  await prisma.promoCode.create({
    data: {
      code,
      percent: 10,
      kind: "single_use",
      ...(burned
        ? { redeemedAt: at, claimToken: burned.token, redeemedByOrderCode: burned.order, timesRedeemed: 1 }
        : {}),
    },
  });
  return code;
}

beforeAll(async () => {
  await prisma.$connect();
}, 30_000);

afterAll(async () => {
  await prisma.promoCode.deleteMany({ where: { code: { startsWith: RUN_PREFIX } } });
  await prisma.$disconnect();
}, 30_000);

const ROUNDS = 40;

describe("E5 interleavings (real MongoDB)", () => {
  it("E5a cancel-release vs a new customer's claim: never a claimed row that is also released, never two holders", async () => {
    const seen = { claimedAfterRelease: 0, lostBeforeRelease: 0 };
    for (let i = 0; i < ROUNDS; i++) {
      const oA = `OA${i}${RUN_PREFIX}`.slice(0, 12);
      const code = await seed({ token: tok(), order: oA });
      const tB = tok();
      const [released, claim] = await Promise.all([
        releaseSingleUseByOrderCode(oA),
        claimSingleUse(code, tB, new Date()),
      ]);
      const row = (await findPromoByCode(code))!;
      expect(released, "the release always matches the burned row").toBe(true);
      if (claim === "claimed") {
        seen.claimedAfterRelease++;
        expect(row.redeemedAt).not.toBeNull();
        expect(row.claimToken).toBe(tB);
        expect(row.redeemedByOrderCode).toBeNull(); // old stamp gone, not inherited by B
        expect(row.timesRedeemed).toBe(2);
      } else {
        seen.lostBeforeRelease++;
        expect(row.redeemedAt).toBeNull(); // released, B simply lost the race (safe)
        expect(row.claimToken).toBeNull();
      }
    }
    console.log("[E5a]", JSON.stringify(seen));
  }, 120_000);

  it("E5b reopen re-claim vs customer claim on an unburned code: exactly one holder", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const code = await seed();
      const t1 = tok();
      const t2 = tok();
      const [a, b] = await Promise.all([
        claimSingleUse(code, t1, new Date()),
        claimSingleUse(code, t2, new Date()),
      ]);
      expect([a, b].filter((x) => x === "claimed")).toHaveLength(1);
      const row = (await findPromoByCode(code))!;
      expect(row.claimToken).toBe(a === "claimed" ? t1 : t2);
      expect(row.timesRedeemed).toBe(1);
    }
  }, 120_000);

  it("E5c release + two claims at once from a burned state: at most one new holder", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const oA = `OC${i}${RUN_PREFIX}`.slice(0, 12);
      const code = await seed({ token: tok(), order: oA });
      const t1 = tok();
      const t2 = tok();
      const [, c1, c2] = await Promise.all([
        releaseSingleUseByOrderCode(oA),
        claimSingleUse(code, t1, new Date()),
        claimSingleUse(code, t2, new Date()),
      ]);
      const wins = [c1, c2].filter((x) => x === "claimed").length;
      expect(wins).toBeLessThanOrEqual(1);
      const row = (await findPromoByCode(code))!;
      if (wins === 1) expect(row.claimToken).toBe(c1 === "claimed" ? t1 : t2);
      else expect(row.redeemedAt).toBeNull();
    }
  }, 120_000);

  it("E5d late / replayed releases and stamps from an OLD holder never un-burn the NEW holder", async () => {
    for (let i = 0; i < 10; i++) {
      const tA = tok();
      const tB = tok();
      const oA = `OD${i}${RUN_PREFIX}`.slice(0, 12);
      const code = await seed();
      expect(await claimSingleUse(code, tA, new Date())).toBe("claimed");
      expect(await stampRedeemedOrderCode(tA, oA)).toBe(true);
      expect(await releaseSingleUseByClaimToken(tA)).toBe(true);
      expect(await claimSingleUse(code, tB, new Date())).toBe("claimed");
      // old holder's fire-and-forget leftovers arrive late
      expect(await releaseSingleUseByClaimToken(tA)).toBe(false);
      expect(await stampRedeemedOrderCode(tA, oA)).toBe(false);
      expect(await releaseSingleUseByOrderCode(oA)).toBe(false);
      const row = (await findPromoByCode(code))!;
      expect(row.redeemedAt).not.toBeNull();
      expect(row.claimToken).toBe(tB);
    }
  }, 120_000);
});

describe("C2 hostile values reaching the native claim command", () => {
  it("claimSingleUse treats every hostile string as a literal, exact-match code", async () => {
    const real = await seed();
    const before = (await findPromoByCode(real))!;
    const hostile = [
      ".*",
      `${RUN_PREFIX}.*`,
      `^${RUN_PREFIX}`,
      "$where",
      '{"$ne":null}',
      "{ $gt: '' }",
      `${real}' || '1'=='1`,
      "",
      "\u0000",
    ];
    for (const h of hostile) {
      expect(await claimSingleUse(h, tok(), new Date()), JSON.stringify(h)).toBe("lost");
    }
    const after = (await findPromoByCode(real))!;
    expect(after.redeemedAt).toBeNull();
    expect(after.claimToken).toBeNull();
    expect(after.timesRedeemed).toBe(before.timesRedeemed);
    // a hostile token string cannot match other rows' tokens
    const burned = await seed({ token: "real-token", order: "OX1" });
    expect(await releaseSingleUseByClaimToken(".*")).toBe(false);
    expect(await releaseSingleUseByClaimToken('{"$ne":null}')).toBe(false);
    expect((await findPromoByCode(burned))!.redeemedAt).not.toBeNull();
    expect(await releaseSingleUseById("not-an-object-id").catch(() => "threw")).toBeDefined();
  }, 60_000);
});

describe("I1 (D) the unique index on PromoCode.code exists on the e2e database", () => {
  it("a second row with an existing code is refused", async () => {
    const code = await seed();
    await expect(
      prisma.promoCode.create({ data: { code, percent: 10, kind: "single_use" } }),
    ).rejects.toMatchObject({ code: "P2002" });
  }, 30_000);
});
