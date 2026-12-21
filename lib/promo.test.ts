import { describe, it, expect, vi } from "vitest";
import {
  formatPromoCode,
  generateSingleUseCode,
  isPromoRedeemable,
  normalizePromoCode,
  PROMO_CODE_MAX_LENGTH,
  type RedeemablePromo,
} from "./promo";

describe("normalizePromoCode", () => {
  it("uppercases and strips spaces and dashes", () => {
    expect(normalizePromoCode("gc-abcd-1234")).toBe("GCABCD1234");
    expect(normalizePromoCode("  august 2026 ")).toBe("AUGUST2026");
    expect(normalizePromoCode("A U G-U-S T")).toBe("AUGUST");
  });

  it("aliases every spelling of the same code onto ONE canonical form", () => {
    // The Mongo unique index is case-sensitive: without this collapse the
    // customer typing the code off a printed card would miss the row.
    const spellings = [
      "gc-abcd-1234",
      "GC-ABCD-1234",
      "Gc Abcd 1234",
      "GCABCD1234",
      "  gcabcd1234  ",
    ];
    for (const s of spellings) {
      expect(normalizePromoCode(s)).toBe("GCABCD1234");
    }
  });

  it("rejects an empty result", () => {
    expect(normalizePromoCode("")).toBeNull();
    expect(normalizePromoCode("   ")).toBeNull();
    expect(normalizePromoCode("---")).toBeNull();
    expect(normalizePromoCode(" - - ")).toBeNull();
  });

  it("accepts exactly 24 canonical chars and rejects 25", () => {
    expect(PROMO_CODE_MAX_LENGTH).toBe(24);
    const twentyFour = "A".repeat(24);
    expect(normalizePromoCode(twentyFour)).toBe(twentyFour);
    expect(normalizePromoCode("A".repeat(25))).toBeNull();
    // Length is measured AFTER stripping: 24 letters + 6 dashes still fits.
    expect(normalizePromoCode("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")).toBe(
      "A".repeat(24),
    );
  });

  it("rejects anything outside [A-Z0-9] after normalization", () => {
    expect(normalizePromoCode('{"$ne":null}')).toBeNull(); // Mongo operator payload
    expect(normalizePromoCode("AUG.*")).toBeNull(); // regex payload
    expect(normalizePromoCode("<script>")).toBeNull();
    expect(normalizePromoCode("AUG;DROP")).toBeNull();
    expect(normalizePromoCode("CAFÉ10")).toBeNull();
    expect(normalizePromoCode("AUG_2026")).toBeNull(); // underscore is not a separator
    expect(normalizePromoCode("10%OFF")).toBeNull();
  });

  it("treats SQL-looking words as an ordinary (non-existent) code, not an error", () => {
    // "DROP TABLE" is alphabetic, so it normalizes cleanly — and is then just
    // a `findUnique` for a row that does not exist. Nothing to escape: the
    // charset gate above is what keeps operator/regex payloads out.
    expect(normalizePromoCode("DROP TABLE")).toBe("DROPTABLE");
  });
});

describe("formatPromoCode", () => {
  it("groups a generated code as GC-XXXX-XXXX", () => {
    expect(formatPromoCode("GC7K2M9XPQ")).toBe("GC-7K2M-9XPQ");
    expect(formatPromoCode("GC00000000")).toBe("GC-0000-0000");
  });

  it("returns non-generated codes unchanged", () => {
    expect(formatPromoCode("AUGUST2026")).toBe("AUGUST2026");
    expect(formatPromoCode("GC")).toBe("GC");
    expect(formatPromoCode("GCABCD123")).toBe("GCABCD123"); // 9 chars, not 10
    expect(formatPromoCode("GCABCD12345")).toBe("GCABCD12345"); // 11 chars
    expect(formatPromoCode("GCABCDI234")).toBe("GCABCDI234"); // "I" is off-alphabet
  });

  it("round-trips: a formatted generated code normalizes back to canonical", () => {
    const canonical = generateSingleUseCode();
    expect(normalizePromoCode(formatPromoCode(canonical))).toBe(canonical);
  });
});

describe("generateSingleUseCode", () => {
  it("is GC + 8 chars of the confusable-free alphabet", () => {
    const code = generateSingleUseCode();
    expect(code).toHaveLength(10);
    expect(code.startsWith("GC")).toBe(true);
    expect(code).toMatch(/^GC[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/);
  });

  it("never emits I, L, O or U in the random body (1000 samples)", () => {
    // The prefix is literally "GC", so only the body is under test.
    for (let i = 0; i < 1000; i++) {
      expect(generateSingleUseCode().slice(2)).not.toMatch(/[ILOU]/);
    }
  });

  it("draws from 40 bits: 1000 samples are all distinct", () => {
    // 32^8 = 2^40. Birthday collision odds over 1000 draws are ~4.5e-7 —
    // a collision here means the generator lost entropy, not bad luck.
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) seen.add(generateSingleUseCode());
    expect(seen.size).toBe(1000);
  });

  it("never draws from Math.random — codes are crypto-generated", () => {
    // Locks the entropy source itself: a Math.random implementation passes
    // every format/uniqueness test above, so only this spy bites that swap.
    const spy = vi.spyOn(Math, "random");
    try {
      for (let i = 0; i < 50; i++) generateSingleUseCode();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

const NOW = new Date("2026-08-20T18:00:00.000Z");

function promo(overrides: Partial<RedeemablePromo> = {}): RedeemablePromo {
  return {
    kind: "seasonal",
    active: true,
    minSubtotal: null,
    startsAt: null,
    expiresAt: null,
    redeemedAt: null,
    ...overrides,
  };
}

describe("isPromoRedeemable", () => {
  it("accepts an active code with no window and no minimum", () => {
    expect(isPromoRedeemable(promo(), NOW, 18.95)).toEqual({ ok: true });
  });

  it("rejects a switched-off code", () => {
    expect(isPromoRedeemable(promo({ active: false }), NOW, 18.95)).toEqual({
      ok: false,
      reason: "inactive",
    });
  });

  it("rejects a code whose start is still in the future", () => {
    const startsAt = new Date("2026-08-20T18:00:00.001Z"); // NOW + 1ms
    expect(isPromoRedeemable(promo({ startsAt }), NOW, 18.95)).toEqual({
      ok: false,
      reason: "not_started",
    });
  });

  it("accepts startsAt exactly at now, and in the past", () => {
    expect(isPromoRedeemable(promo({ startsAt: NOW }), NOW, 18.95)).toEqual({
      ok: true,
    });
    expect(
      isPromoRedeemable(
        promo({ startsAt: new Date("2026-08-01T04:00:00.000Z") }),
        NOW,
        18.95,
      ),
    ).toEqual({ ok: true });
  });

  it("accepts expiresAt exactly at now (inclusive end-of-day instant)", () => {
    expect(isPromoRedeemable(promo({ expiresAt: NOW }), NOW, 18.95)).toEqual({
      ok: true,
    });
  });

  it("rejects one millisecond after expiry", () => {
    const expiresAt = new Date("2026-08-20T17:59:59.999Z"); // NOW - 1ms
    expect(isPromoRedeemable(promo({ expiresAt }), NOW, 18.95)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("rejects a single-use code that already burned", () => {
    const used = promo({
      kind: "single_use",
      redeemedAt: new Date("2026-08-19T20:00:00.000Z"),
    });
    expect(isPromoRedeemable(used, NOW, 18.95)).toEqual({
      ok: false,
      reason: "already_used",
    });
  });

  it("accepts an unburned single-use code inside its window", () => {
    const fresh = promo({
      kind: "single_use",
      startsAt: new Date("2026-08-01T04:00:00.000Z"),
      expiresAt: new Date("2026-09-01T03:59:59.999Z"),
    });
    expect(isPromoRedeemable(fresh, NOW, 18.95)).toEqual({ ok: true });
  });

  it("ignores redeemedAt on a seasonal code (only single-use burns)", () => {
    const seasonal = promo({
      kind: "seasonal",
      redeemedAt: new Date("2026-08-19T20:00:00.000Z"),
    });
    expect(isPromoRedeemable(seasonal, NOW, 18.95)).toEqual({ ok: true });
  });

  it("compares the minimum against the PRE-discount subtotal, inclusive", () => {
    const min25 = promo({ minSubtotal: 25 });
    expect(isPromoRedeemable(min25, NOW, 25)).toEqual({ ok: true }); // exactly at
    expect(isPromoRedeemable(min25, NOW, 25.01)).toEqual({ ok: true });
    expect(isPromoRedeemable(min25, NOW, 24.99)).toEqual({
      ok: false,
      reason: "below_min",
    });
    expect(isPromoRedeemable(min25, NOW, 0)).toEqual({
      ok: false,
      reason: "below_min",
    });
  });

  it("applies no minimum when minSubtotal is null", () => {
    expect(isPromoRedeemable(promo(), NOW, 0)).toEqual({ ok: true });
  });

  it("reports the FIRST failing check, in the documented precedence", () => {
    // A row failing everything: the reason must be stable and must not leak
    // the cart-dependent one.
    const allBad = promo({
      kind: "single_use",
      active: false,
      startsAt: new Date("2026-09-01T04:00:00.000Z"),
      expiresAt: new Date("2026-08-01T03:59:59.999Z"),
      redeemedAt: new Date("2026-08-10T00:00:00.000Z"),
      minSubtotal: 100,
    });
    expect(isPromoRedeemable(allBad, NOW, 10)).toEqual({
      ok: false,
      reason: "inactive",
    });

    // Same row, switched on: window beats burn beats minimum.
    const notStarted = { ...allBad, active: true };
    expect(isPromoRedeemable(notStarted, NOW, 10)).toEqual({
      ok: false,
      reason: "not_started",
    });

    const expired = { ...notStarted, startsAt: null };
    expect(isPromoRedeemable(expired, NOW, 10)).toEqual({
      ok: false,
      reason: "expired",
    });

    const burned = { ...expired, expiresAt: null };
    expect(isPromoRedeemable(burned, NOW, 10)).toEqual({
      ok: false,
      reason: "already_used",
    });

    const belowMin = { ...burned, redeemedAt: null };
    expect(isPromoRedeemable(belowMin, NOW, 10)).toEqual({
      ok: false,
      reason: "below_min",
    });

    // …and with a big enough cart, the same row is finally redeemable.
    expect(isPromoRedeemable(belowMin, NOW, 100)).toEqual({ ok: true });
  });
});
