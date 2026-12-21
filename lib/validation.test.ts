import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { orderRequestSchema, pickupDetailsSchema } from "./validation";

// 2026-07-05T22:00:00Z == 18:00 in America/Toronto (EDT, UTC-4).
const TORONTO_6PM_UTC = new Date("2026-07-05T22:00:00Z");

const base = {
  name: "Test Customer",
  phone: "416 967 1111",
  email: "",
  pickupTimeOption: "later" as const,
};

describe("pickupDetailsSchema pickupTime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TORONTO_6PM_UTC);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts a well-formed future time inside the window", () => {
    const r = pickupDetailsSchema.safeParse({ ...base, pickupTime: "19:30" });
    expect(r.success).toBe(true);
  });

  it("rejects malformed times that lexically sort inside the window", () => {
    // "1a:00" sorts between "11:30" and "22:45" so a pure string-range
    // comparison lets it through; the format regex must reject it.
    for (const bad of ["1a:00", "12:0x", "12;30", "9:30"]) {
      const r = pickupDetailsSchema.safeParse({ ...base, pickupTime: bad });
      expect(r.success, `expected "${bad}" to be rejected`).toBe(false);
    }
  });

  it("rejects times outside the pickup window", () => {
    for (const bad of ["11:29", "22:46", "23:00"]) {
      const r = pickupDetailsSchema.safeParse({ ...base, pickupTime: bad });
      expect(r.success, `expected "${bad}" to be rejected`).toBe(false);
    }
  });

  it("rejects a pickup time earlier than the current Toronto time", () => {
    // Now is 18:00 Toronto; noon is in the past.
    const r = pickupDetailsSchema.safeParse({ ...base, pickupTime: "12:00" });
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(JSON.stringify(r.error.flatten())).toMatch(/passed/i);
    }
  });

  it("accepts asap orders without a pickupTime regardless of clock", () => {
    const r = pickupDetailsSchema.safeParse({
      ...base,
      pickupTimeOption: "asap" as const,
      pickupTime: undefined,
    });
    expect(r.success).toBe(true);
  });
});

// The promo pair is an ECHO: the code the customer applied plus the percent
// their cart displayed. The route compares that percent against the stored row,
// so one half without the other is meaningless and must never parse.
describe("orderRequestSchema promo fields", () => {
  const baseOrder = {
    items: [{ menuItemId: "pho-tai", quantity: 1 }],
    pickupDetails: {
      name: "Test Customer",
      phone: "416 967 1111",
      pickupTimeOption: "asap" as const,
    },
  };

  it("accepts an order carrying no promo fields at all", () => {
    const r = orderRequestSchema.safeParse(baseOrder);
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.promoCode).toBeUndefined();
      expect(r.data.promoPercent).toBeUndefined();
    }
  });

  it("accepts a code and its percent together, trimming the code", () => {
    const r = orderRequestSchema.safeParse({
      ...baseOrder,
      promoCode: "  GC-7K2M-9XPQ  ",
      promoPercent: 10,
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.promoCode).toBe("GC-7K2M-9XPQ");
      expect(r.data.promoPercent).toBe(10);
    }
  });

  it("rejects a code with no percent", () => {
    const r = orderRequestSchema.safeParse({
      ...baseOrder,
      promoCode: "AUGUST2026",
    });
    expect(r.success).toBe(false);
  });

  it("rejects a percent with no code", () => {
    const r = orderRequestSchema.safeParse({ ...baseOrder, promoPercent: 10 });
    expect(r.success).toBe(false);
  });

  it("rejects a non-finite percent — NaN must never reach the money math", () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const r = orderRequestSchema.safeParse({
        ...baseOrder,
        promoCode: "AUGUST2026",
        promoPercent: bad,
      });
      expect(r.success, `expected ${bad} to be rejected`).toBe(false);
    }
  });

  it("rejects malformed promo types and out-of-range percents", () => {
    const bad: Array<Record<string, unknown>> = [
      { promoCode: 12345, promoPercent: 10 },
      { promoCode: "AUGUST2026", promoPercent: "10" },
      { promoCode: "AUGUST2026", promoPercent: 10.5 },
      { promoCode: "AUGUST2026", promoPercent: -1 },
      // 0 is outside the plan's 1..100 percent range: no stored code can be
      // 0%, so a 0 echo is always a mismatch — dead at the schema.
      { promoCode: "AUGUST2026", promoPercent: 0 },
      { promoCode: "AUGUST2026", promoPercent: 101 },
      { promoCode: "A".repeat(33), promoPercent: 10 },
      { promoCode: null, promoPercent: null },
    ];
    for (const promo of bad) {
      const r = orderRequestSchema.safeParse({ ...baseOrder, ...promo });
      expect(r.success, `expected ${JSON.stringify(promo)} to be rejected`).toBe(
        false,
      );
    }
  });
});
