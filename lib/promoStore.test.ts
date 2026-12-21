/**
 * MERGE GATE — runs against a REAL MongoDB (`TEST_DATABASE_URL` from
 * `.env.local`, a throwaway Atlas database). A mocked Prisma cannot prove what
 * this file exists to prove: that the single-use claim is a genuine
 * compare-and-set inside MongoDB, so two customers submitting one code in the
 * same instant produce exactly one discounted order.
 *
 * It FAILS (never skips) when the test database is unreachable or
 * unconfigured — a silent skip would turn the gate into decoration.
 *
 * Every row this suite writes carries a per-run code prefix and is deleted in
 * `afterAll`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Prisma } from "@prisma/client";
// Type-only: erased at compile time, so it does NOT load the module ahead of
// the dynamic imports below (which is the whole point of that dance).
import type { UpdatePromoPatch } from "./promoStore";

function envValue(source: string, key: string): string | undefined {
  const match = source.match(new RegExp(`^${key}\\s*=\\s*(.*)$`, "m"));
  if (!match) return undefined;
  const value = match[1].trim().replace(/^["']|["']$/g, "");
  return value.length > 0 ? value : undefined;
}

/**
 * vitest loads no env files, so the URL is read straight out of `.env.local`
 * (an explicit `TEST_DATABASE_URL` in the environment wins, for CI).
 */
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
    throw new Error(
      "TEST_DATABASE_URL is not set (checked the environment and .env.local). " +
        "promoStore's concurrency suite is a merge gate and refuses to run without a real test database.",
    );
  }
  // This repo's .env.local also holds the PRODUCTION url. Refuse to run if the
  // two ever end up the same — these tests write and delete rows.
  if (url === envValue(dotEnvLocal, "DATABASE_URL")) {
    throw new Error(
      "TEST_DATABASE_URL equals DATABASE_URL — refusing to run destructive tests against the production database.",
    );
  }
  return url;
}

// The prisma singleton reads DATABASE_URL when the client is CONSTRUCTED, so
// the test database has to be in the environment before `./prisma` is loaded.
// Hence the dynamic imports below (static imports would run first) — this
// keeps the mechanism inside the one suite that needs it, with no vitest
// config or setup file, and no path by which a test reaches production.
process.env.DATABASE_URL = testDatabaseUrl();

const { prisma } = await import("./prisma");
const {
  assertCodeIndex,
  claimSingleUse,
  createSeasonalPromo,
  deletePromo,
  findPromoByCode,
  findPromoById,
  generateSingleUsePromo,
  listPromos,
  PromoCodeExistsError,
  recordSeasonalRedemption,
  releaseSingleUseByClaimToken,
  releaseSingleUseByOrderCode,
  releaseSingleUseById,
  stampRedeemedOrderCode,
  updatePromo,
} = await import("./promoStore");

/** 9 canonical chars; every code this run creates starts with it. */
const RUN_PREFIX = `ZZT${randomBytes(3).toString("hex").toUpperCase()}`;
const created: string[] = [];
let sequence = 0;

function nextCode(): string {
  sequence += 1;
  const code = `${RUN_PREFIX}${String(sequence).padStart(3, "0")}`;
  created.push(code);
  return code;
}

function token(): string {
  return randomBytes(16).toString("hex");
}

async function seedPromo(
  overrides: Partial<Prisma.PromoCodeCreateInput> = {},
): Promise<string> {
  const code = nextCode();
  await prisma.promoCode.create({
    data: { code, percent: 10, kind: "single_use", ...overrides },
  });
  return code;
}

beforeAll(async () => {
  // Connect explicitly so an unreachable database fails HERE, loudly, instead
  // of as a confusing timeout inside the first race assertion.
  await prisma.$connect();
}, 30_000);

afterAll(async () => {
  // Swept by PREFIX, not by the created[] list: the kind-smuggle test carries
  // a `${RUN_PREFIX}STOLEN` code in its hostile patch, and a MUTATED
  // `updatePromo` (validators run those) can rename a row to it — a name the
  // list never knew. Two such rows were found leaked in the test DB (S10).
  await prisma.promoCode.deleteMany({
    where: { code: { startsWith: RUN_PREFIX } },
  });
  await prisma.$disconnect();
}, 30_000);

describe("claimSingleUse — concurrency (merge gate)", () => {
  it("five simultaneous claims on one code: exactly one wins, the row is never torn", async () => {
    // The bug this bites: a read-then-write claim. Concurrent requests all
    // read `redeemedAt: null`, all write, several orders get the discount and
    // a later claimToken overwrites the winner's (so the release path then
    // un-burns a code that is still paying for an order).
    const ROUNDS = 5;
    const RACERS = 5;
    const summary = { rounds: 0, claimed: 0, lost: 0 };

    for (let round = 0; round < ROUNDS; round++) {
      const code = await seedPromo();
      const tokens = Array.from({ length: RACERS }, () => token());
      const now = new Date();

      const results = await Promise.all(
        tokens.map((t) => claimSingleUse(code, t, now)),
      );

      summary.rounds += 1;
      summary.claimed += results.filter((r) => r === "claimed").length;
      summary.lost += results.filter((r) => r === "lost").length;

      expect(results.filter((r) => r === "claimed")).toHaveLength(1);
      expect(results.filter((r) => r === "lost")).toHaveLength(RACERS - 1);

      const row = await findPromoByCode(code);
      const winnerToken = tokens[results.indexOf("claimed")];
      expect(row?.claimToken).toBe(winnerToken);
      expect(row?.redeemedAt).not.toBeNull();
      // The winner's increment landed exactly once: more would mean multiple
      // writes took, 0 would mean the claim and the stats bump were separate.
      expect(row?.timesRedeemed).toBe(1);
    }

    expect(summary).toEqual({ rounds: 5, claimed: 5, lost: 20 });
  }, 60_000);

  it("five simultaneous seasonal redemptions count exactly five", async () => {
    // Seasonal codes never claim; usage is a server-side $inc, so parallel
    // orders on the same code cannot lose a count to last-write-wins.
    const code = nextCode();
    await createSeasonalPromo({ code, percent: 10 });
    const now = new Date();

    await Promise.all(
      Array.from({ length: 5 }, () => recordSeasonalRedemption(code, now)),
    );

    const row = await findPromoByCode(code);
    expect(row?.timesRedeemed).toBe(5);
    expect(row?.lastRedeemedAt?.getTime()).toBe(now.getTime());
  }, 30_000);
});

describe("claimSingleUse — the filter carries the row's race state", () => {
  it("loses on a switched-off code", async () => {
    const code = await seedPromo({ active: false });
    expect(await claimSingleUse(code, token(), new Date())).toBe("lost");
  }, 30_000);

  it("loses on an expired code", async () => {
    const code = await seedPromo({
      expiresAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    expect(await claimSingleUse(code, token(), new Date())).toBe("lost");
  }, 30_000);

  it("loses on a code that has not started yet", async () => {
    const code = await seedPromo({
      startsAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(await claimSingleUse(code, token(), new Date())).toBe("lost");
  }, 30_000);

  it("claims inside the window and loses on the second attempt", async () => {
    const code = await seedPromo({
      startsAt: new Date(Date.now() - 60 * 60 * 1000),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(await claimSingleUse(code, token(), new Date())).toBe("claimed");
    expect(await claimSingleUse(code, token(), new Date())).toBe("lost");
  }, 30_000);

  it("claims BOTH stored shapes: optional fields absent, and written as null", async () => {
    // Prisma-on-Mongo omits the key entirely when a create leaves an optional
    // field out, and writes an explicit null when the create passes one — so
    // two physically different documents describe the same fresh code. A
    // filter that only matches `redeemedAt: null` misses the first shape and
    // loses every claim on a freshly generated code.
    const absent = await seedPromo(); // no redeemedAt / startsAt / expiresAt key
    const explicitNull = nextCode();
    await prisma.promoCode.create({
      data: {
        code: explicitNull,
        percent: 10,
        kind: "single_use",
        redeemedAt: null,
        claimToken: null,
        startsAt: null,
        expiresAt: null,
      },
    });

    expect(await claimSingleUse(absent, token(), new Date())).toBe("claimed");
    expect(await claimSingleUse(explicitNull, token(), new Date())).toBe(
      "claimed",
    );
  }, 30_000);

  it("loses on a seasonal code (wrong kind) and on an unknown code", async () => {
    const seasonal = nextCode();
    await createSeasonalPromo({ code: seasonal, percent: 15 });
    expect(await claimSingleUse(seasonal, token(), new Date())).toBe("lost");
    expect(await claimSingleUse(`${RUN_PREFIX}NOPE`, token(), new Date())).toBe(
      "lost",
    );
  }, 30_000);
});

describe("release + stamp", () => {
  it("releases once, is a no-op the second time, and lets the code be claimed again", async () => {
    const code = await seedPromo();
    const first = token();
    expect(await claimSingleUse(code, first, new Date())).toBe("claimed");

    expect(await releaseSingleUseByClaimToken(first)).toBe(true);
    // Idempotent by construction: the retry matches nothing.
    expect(await releaseSingleUseByClaimToken(first)).toBe(false);

    const released = await findPromoByCode(code);
    expect(released?.redeemedAt).toBeNull();
    expect(released?.claimToken).toBeNull();
    expect(released?.redeemedByOrderCode).toBeNull();
    // "Times used" is gross and never decremented.
    expect(released?.timesRedeemed).toBe(1);

    const second = token();
    expect(await claimSingleUse(code, second, new Date())).toBe("claimed");
    const reclaimed = await findPromoByCode(code);
    expect(reclaimed?.claimToken).toBe(second);
    expect(reclaimed?.timesRedeemed).toBe(2);
  }, 30_000);

  it("stamps the order code, then releases by it (the staff-cancel path)", async () => {
    const code = await seedPromo();
    const claimToken = token();
    const orderCode = `${RUN_PREFIX.slice(0, 6)}`;
    expect(await claimSingleUse(code, claimToken, new Date())).toBe("claimed");

    expect(await stampRedeemedOrderCode(claimToken, orderCode)).toBe(true);
    expect((await findPromoByCode(code))?.redeemedByOrderCode).toBe(orderCode);

    expect(await releaseSingleUseByOrderCode(orderCode)).toBe(true);
    const row = await findPromoByCode(code);
    expect(row?.redeemedAt).toBeNull();
    expect(row?.claimToken).toBeNull();
    expect(row?.redeemedByOrderCode).toBeNull();

    expect(await releaseSingleUseByOrderCode(orderCode)).toBe(false);
  }, 30_000);
});

describe("create + lookup", () => {
  // Pins the REAL reply shape of `listIndexes` (the guard's unit tests mock
  // it): if this parser ever misread MongoDB, every create would be refused.
  it("sees the unique index on code in the real database", async () => {
    await expect(assertCodeIndex()).resolves.toBeUndefined();
  });

  it("stores a seasonal code with its window and minimum", async () => {
    const code = nextCode();
    const startsAt = new Date("2026-09-01T04:00:00.000Z");
    const expiresAt = new Date("2026-10-01T03:59:59.999Z");
    const promo = await createSeasonalPromo({
      code,
      label: "September",
      percent: 15,
      minSubtotal: 25,
      startsAt,
      expiresAt,
    });
    expect(promo.kind).toBe("seasonal");
    expect(promo.active).toBe(true);
    expect(promo.timesRedeemed).toBe(0);

    const row = await findPromoByCode(code);
    expect(row?.label).toBe("September");
    expect(row?.percent).toBe(15);
    expect(row?.minSubtotal).toBe(25);
    expect(row?.startsAt?.getTime()).toBe(startsAt.getTime());
    expect(row?.expiresAt?.getTime()).toBe(expiresAt.getTime());
  }, 30_000);

  it("throws PromoCodeExistsError when the code is taken (P2002)", async () => {
    const code = nextCode();
    await createSeasonalPromo({ code, percent: 10 });
    await expect(createSeasonalPromo({ code, percent: 20 })).rejects.toThrow(
      PromoCodeExistsError,
    );
  }, 30_000);

  it("generates a single-use code in canonical GC form", async () => {
    const promo = await generateSingleUsePromo({ percent: 20, label: "Sorry" });
    created.push(promo.code);
    expect(promo.code).toMatch(/^GC[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
    expect(promo.kind).toBe("single_use");
    expect(promo.redeemedAt).toBeNull();
    expect(await findPromoByCode(promo.code)).not.toBeNull();
  }, 30_000);

  it("looks up by exact canonical code only (the unique index is case-sensitive)", async () => {
    const code = await seedPromo();
    expect((await findPromoByCode(code))?.code).toBe(code);
    expect(await findPromoByCode(code.toLowerCase())).toBeNull();
    expect(await findPromoByCode(`${RUN_PREFIX}MISSING`)).toBeNull();
  }, 30_000);
});

// ---- Owner dashboard surface (S5) ----

/** Same seed, but hands back the row — the dashboard addresses rows by id. */
async function seedRow(overrides: Partial<Prisma.PromoCodeCreateInput> = {}) {
  const code = nextCode();
  return prisma.promoCode.create({
    data: { code, percent: 10, kind: "single_use", ...overrides },
  });
}

/** Well-formed ObjectId hex that no row carries. */
const MISSING_ID = "0123456789abcdef01234567";

describe("dashboard CRUD (list / update / delete)", () => {
  it("lists codes newest first", async () => {
    const oldest = await seedRow({ createdAt: new Date("2026-01-01T00:00:00Z") });
    const newest = await seedRow({ createdAt: new Date("2026-03-01T00:00:00Z") });
    const middle = await seedRow({ createdAt: new Date("2026-02-01T00:00:00Z") });

    const mine = new Set([oldest.id, middle.id, newest.id]);
    const ordered = (await listPromos())
      .filter((p) => mine.has(p.id))
      .map((p) => p.id);

    expect(ordered).toEqual([newest.id, middle.id, oldest.id]);
  }, 30_000);

  it("edits the fields the owner owns — and can never change `kind`", async () => {
    const row = await seedRow({ label: "Sorry" });
    // The shape a JSON body could smuggle in. `updatePromo` assembles its write
    // key by key, so the extra fields are dropped rather than written.
    const smuggled = {
      percent: 20,
      label: "Apology",
      kind: "seasonal",
      code: `${RUN_PREFIX}STOLEN`,
    } as unknown as UpdatePromoPatch;

    const result = await updatePromo(row.id, smuggled);
    expect(result?.previous.percent).toBe(10);
    expect(result?.updated.percent).toBe(20);
    expect(result?.updated.label).toBe("Apology");

    const stored = await findPromoById(row.id);
    // Still single-use: flipping a spent code to seasonal would resurrect it as
    // an unlimited discount (isPromoRedeemable only checks redeemedAt for
    // single-use rows), and renaming it would orphan its order history.
    expect(stored?.kind).toBe("single_use");
    expect(stored?.code).toBe(row.code);
  }, 30_000);

  it("refuses a percent outside 1..100 and writes nothing", async () => {
    const row = await seedRow();
    for (const bad of [0, 101, 10.5, Number.NaN]) {
      await expect(updatePromo(row.id, { percent: bad })).rejects.toThrow(
        RangeError,
      );
    }
    expect((await findPromoById(row.id))?.percent).toBe(10);
  }, 30_000);

  it("clears label, minimum and window when the patch says null", async () => {
    const row = await seedRow({
      label: "September",
      minSubtotal: 25,
      startsAt: new Date("2026-09-01T04:00:00.000Z"),
      expiresAt: new Date("2026-10-01T03:59:59.999Z"),
    });

    const result = await updatePromo(row.id, {
      label: null,
      minSubtotal: null,
      startsAt: null,
      expiresAt: null,
    });

    expect(result?.updated).toMatchObject({
      label: null,
      minSubtotal: null,
      startsAt: null,
      expiresAt: null,
      percent: 10, // untouched: `undefined` means "leave it alone"
    });
    // `previous` still carries the old values — the audit log's old→new pairs
    // are read off it.
    expect(result?.previous.minSubtotal).toBe(25);
    expect(result?.previous.expiresAt?.toISOString()).toBe(
      "2026-10-01T03:59:59.999Z",
    );
  }, 30_000);

  it("reports null for an id that isn't there", async () => {
    expect(await updatePromo(MISSING_ID, { percent: 20 })).toBeNull();
    expect(await deletePromo(MISSING_ID)).toBeNull();
    expect(await findPromoById(MISSING_ID)).toBeNull();
  }, 30_000);

  it("deletes the row and hands back what it deleted", async () => {
    const row = await seedRow({
      redeemedAt: new Date(),
      redeemedByOrderCode: "ABC234",
    });

    const removed = await deletePromo(row.id);
    expect(removed?.code).toBe(row.code);
    // The audit line for a burned code has to name the order it paid for.
    expect(removed?.redeemedByOrderCode).toBe("ABC234");
    expect(await findPromoById(row.id)).toBeNull();
    expect(await deletePromo(row.id)).toBeNull();
  }, 30_000);
});

describe("releaseSingleUseById (the staff release button)", () => {
  it("releases a burned code and lets it be claimed again", async () => {
    const row = await seedRow();
    const claimToken = token();
    expect(await claimSingleUse(row.code, claimToken, new Date())).toBe(
      "claimed",
    );
    expect(await stampRedeemedOrderCode(claimToken, "ABC234")).toBe(true);

    expect(await releaseSingleUseById(row.id)).toBe(true);
    const released = await findPromoById(row.id);
    expect(released?.redeemedAt).toBeNull();
    expect(released?.claimToken).toBeNull();
    expect(released?.redeemedByOrderCode).toBeNull();
    // "Times used" is gross and never decremented.
    expect(released?.timesRedeemed).toBe(1);

    // Nothing left to release; the button reports that honestly.
    expect(await releaseSingleUseById(row.id)).toBe(false);

    expect(await claimSingleUse(row.code, token(), new Date())).toBe("claimed");
    expect((await findPromoById(row.id))?.timesRedeemed).toBe(2);
  }, 30_000);

  it("releases ONLY a burned single-use row", async () => {
    // Never claimed, optional keys absent (what a fresh create writes).
    const fresh = await seedRow();
    expect(await releaseSingleUseById(fresh.id)).toBe(false);

    // Never claimed, keys written as explicit null (the other stored shape).
    const explicitNull = await seedRow({ redeemedAt: null, claimToken: null });
    expect(await releaseSingleUseById(explicitNull.id)).toBe(false);

    // A seasonal row carrying a redeemedAt: the `kind` leg refuses it, and the
    // row is left exactly as it was. Seasonal codes never burn, so there is
    // nothing to hand back.
    const seasonal = await seedRow({ kind: "seasonal", redeemedAt: new Date() });
    expect(await releaseSingleUseById(seasonal.id)).toBe(false);
    expect((await findPromoById(seasonal.id))?.redeemedAt).not.toBeNull();

    expect(await releaseSingleUseById(MISSING_ID)).toBe(false);
  }, 30_000);
});
