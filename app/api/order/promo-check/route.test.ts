import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { PromoCode } from "@prisma/client";

/**
 * The promo-check endpoint's contract: one generic answer for every dead
 * code, the `below_min` carve-out, a preview that comes from the SHARED money
 * function, and — on every path — not one write. `lib/promoStore` is mocked
 * (its real behaviour is proven against a real MongoDB in
 * `lib/promoStore.test.ts`), while `lib/promo` and `lib/pricing` run for real,
 * so the validity and money seams here are the ones production uses.
 */
vi.mock("@/lib/requireSameOrigin", () => ({ isSameOrigin: vi.fn(() => true) }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIp: () => "203.0.113.1",
  retryAfterSeconds: () => 37,
  promoCheckRateLimit: {
    limit: vi.fn(async () => ({
      success: true,
      limit: 15,
      remaining: 14,
      reset: Date.now() + 60_000,
    })),
  },
}));
vi.mock("@/lib/promoStore", () => ({
  findPromoByCode: vi.fn(),
  claimSingleUse: vi.fn(),
  releaseSingleUseByClaimToken: vi.fn(),
  releaseSingleUseByOrderCode: vi.fn(),
  stampRedeemedOrderCode: vi.fn(),
  recordSeasonalRedemption: vi.fn(),
}));

import {
  claimSingleUse,
  findPromoByCode,
  recordSeasonalRedemption,
  releaseSingleUseByClaimToken,
  releaseSingleUseByOrderCode,
  stampRedeemedOrderCode,
} from "@/lib/promoStore";
import { promoCheckRateLimit } from "@/lib/rateLimit";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import { POST } from "./route";

const findPromoMock = vi.mocked(findPromoByCode);
const limitMock = vi.mocked(promoCheckRateLimit.limit);
const sameOriginMock = vi.mocked(isSameOrigin);
const writeMocks = {
  claimSingleUse: vi.mocked(claimSingleUse),
  releaseSingleUseByClaimToken: vi.mocked(releaseSingleUseByClaimToken),
  releaseSingleUseByOrderCode: vi.mocked(releaseSingleUseByOrderCode),
  stampRedeemedOrderCode: vi.mocked(stampRedeemedOrderCode),
  recordSeasonalRedemption: vi.mocked(recordSeasonalRedemption),
};

function promoRow(overrides: Partial<PromoCode> = {}): PromoCode {
  return {
    id: "promo1",
    code: "AUGUST2026",
    label: null,
    percent: 10,
    kind: "seasonal",
    active: true,
    minSubtotal: null,
    startsAt: null,
    expiresAt: null,
    redeemedAt: null,
    claimToken: null,
    redeemedByOrderCode: null,
    timesRedeemed: 0,
    lastRedeemedAt: null,
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    ...overrides,
  };
}

/** Sends a body verbatim, so malformed JSON can be exercised too. */
function postRaw(body: string) {
  return POST(
    new NextRequest("http://localhost:3000/api/order/promo-check", {
      method: "POST",
      body,
    }),
  );
}

function post(body: unknown) {
  return postRaw(JSON.stringify(body));
}

describe("POST /api/order/promo-check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    // THE standing constraint, asserted after EVERY test in this file: a
    // preview may never spend a code. If a later edit teaches this route to
    // claim, count, stamp or release, every test here fails at once.
    for (const [name, mock] of Object.entries(writeMocks)) {
      expect(mock, name).not.toHaveBeenCalled();
    }
    vi.restoreAllMocks();
  });

  it("previews a live seasonal code against a qualifying subtotal", async () => {
    findPromoMock.mockResolvedValueOnce(promoRow());
    const res = await post({ code: "august-2026", subtotal: 18.95 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      valid: true,
      percent: 10,
      minSubtotal: null,
      // 10% of 18.95 = 1.895 -> 1.90 (S1 law: fractional cents round UP).
      discountPreview: 1.9,
    });
    // Looked up in canonical form, exactly as the order POST looks it up.
    expect(findPromoMock).toHaveBeenCalledWith("AUGUST2026");
    expect(findPromoMock).toHaveBeenCalledTimes(1);
    // A verdict is never cacheable.
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("previews the degenerate empty cart as a zero discount", async () => {
    findPromoMock.mockResolvedValueOnce(promoRow());
    const res = await post({ code: "AUGUST2026", subtotal: 0 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      valid: true,
      percent: 10,
      minSubtotal: null,
      discountPreview: 0,
    });
  });

  it("takes the preview from computeCartTotals' rounding law, not its own math", async () => {
    // MUTATION GUARD: 15% of 8.15 = 1.2225. The shared `ceil2` gives 1.23;
    // swapping it for `round2` inside `computeCartTotals` gives 1.22 and this
    // assertion fails — which is the point. Any hand-rolled percent math here
    // (subtotal * percent / 100 rounded any other way) fails it too.
    findPromoMock.mockResolvedValueOnce(promoRow({ percent: 15 }));
    const res = await post({ code: "AUGUST2026", subtotal: 8.15 });
    expect(await res.json()).toMatchObject({ valid: true, discountPreview: 1.23 });
  });

  it("names the minimum — and only the minimum — on a live but under-value cart", async () => {
    // Owner ruling #9: the one carve-out. It fires only for an otherwise-live
    // code, so it leaks nothing a holder of that code does not already have.
    findPromoMock.mockResolvedValueOnce(promoRow({ minSubtotal: 25 }));
    const res = await post({ code: "AUGUST2026", subtotal: 18.95 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      valid: false,
      reason: "below_min",
      minSubtotal: 25,
    });
  });

  it("answers one byte-identical body for every dead code", async () => {
    const cases: Array<[string, PromoCode | null]> = [
      ["unknown", null],
      ["inactive", promoRow({ active: false })],
      ["expired", promoRow({ expiresAt: new Date("2020-01-01T00:00:00Z") })],
      ["not started", promoRow({ startsAt: new Date("2999-01-01T00:00:00Z") })],
      [
        "already used",
        promoRow({ kind: "single_use", redeemedAt: new Date() }),
      ],
    ];
    const seen: Array<[string, number, string, string | null]> = [];
    for (const [label, row] of cases) {
      findPromoMock.mockResolvedValueOnce(row);
      const res = await post({ code: "AUGUST2026", subtotal: 18.95 });
      const body = await res.text();
      // No reason, no minimum, no percent — nothing to distinguish them by.
      expect(body, label).toBe('{"valid":false}');
      seen.push([label, res.status, body, res.headers.get("cache-control")]);
    }
    // Oracle parity: status, bytes and headers identical across all five, so
    // neither the body nor the envelope says which failure it was.
    const [first] = seen;
    for (const [label, status, body, cacheControl] of seen) {
      expect([status, body, cacheControl], label).toEqual([
        first[1],
        first[2],
        first[3],
      ]);
    }
    expect(first[1]).toBe(200);
    // The reasons live in the server log instead.
    const logged = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(logged).toContain(
      "[promo-check] reject code=AUGUST2026 reason=unknown_code",
    );
    expect(logged).toContain(
      "[promo-check] reject code=AUGUST2026 reason=expired",
    );
  });

  it("a dead code that is ALSO below its minimum stays generic — the carve-out never outranks death", async () => {
    // Ruling #9's justification is that below_min only fires on live codes.
    // This pins the invariant at the ROUTE layer too (S4 validator MINOR-1:
    // previously only lib/promo.test.ts guarded the precedence, so a route
    // regression would have shipped past this suite).
    const cases: Array<[string, PromoCode]> = [
      ["inactive", promoRow({ active: false, minSubtotal: 25 })],
      [
        "expired",
        promoRow({
          expiresAt: new Date("2020-01-01T00:00:00Z"),
          minSubtotal: 25,
        }),
      ],
      [
        "already used",
        promoRow({
          kind: "single_use",
          redeemedAt: new Date(),
          minSubtotal: 25,
        }),
      ],
    ];
    for (const [label, row] of cases) {
      findPromoMock.mockResolvedValueOnce(row);
      const res = await post({ code: "AUGUST2026", subtotal: 10 });
      expect(res.status, label).toBe(200);
      expect(await res.text(), label).toBe('{"valid":false}');
    }
  });

  it("rejects a code that cannot be canonicalized without touching the store", async () => {
    const res = await post({ code: "not a code!", subtotal: 18.95 });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"valid":false}');
    expect(findPromoMock).not.toHaveBeenCalled();
    // The unsanitized input must never be echoed into the log.
    const logged = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(logged).toContain("code=<malformed>");
    expect(logged).not.toContain("not a code!");
  });

  it("rate-limits per IP before it reads anything", async () => {
    limitMock.mockResolvedValueOnce({
      success: false,
      limit: 15,
      remaining: 0,
      reset: Date.now() + 37_000,
    });
    const res = await post({ code: "AUGUST2026", subtotal: 18.95 });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("37");
    expect(findPromoMock).not.toHaveBeenCalled();
  });

  it("refuses a cross-origin request before spending rate limit or a read", async () => {
    sameOriginMock.mockReturnValueOnce(false);
    const res = await post({ code: "AUGUST2026", subtotal: 18.95 });
    expect(res.status).toBe(403);
    expect(limitMock).not.toHaveBeenCalled();
    expect(findPromoMock).not.toHaveBeenCalled();
  });

  it("400s on a body the schema will not take, never reading the store", async () => {
    const bodies: Array<[string, unknown]> = [
      ["missing code", { subtotal: 18.95 }],
      ["code not a string", { code: 42, subtotal: 18.95 }],
      ["code too long", { code: "A".repeat(33), subtotal: 18.95 }],
      ["missing subtotal", { code: "AUGUST2026" }],
      // JSON has no NaN literal, so a NaN subtotal can only arrive as null
      // (JSON.stringify(NaN)) or as the malformed body exercised below.
      ["NaN subtotal serializes to null", { code: "AUGUST2026", subtotal: NaN }],
      ["subtotal as string", { code: "AUGUST2026", subtotal: "18.95" }],
      ["negative subtotal", { code: "AUGUST2026", subtotal: -1 }],
      ["subtotal over the ceiling", { code: "AUGUST2026", subtotal: 10_001 }],
    ];
    for (const [label, body] of bodies) {
      const res = await post(body);
      expect(res.status, label).toBe(400);
    }
    const malformed = await postRaw('{"code":"AUGUST2026","subtotal":NaN}');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({ error: "Invalid request body." });
    expect(findPromoMock).not.toHaveBeenCalled();
  });

  it("answers 503, not a verdict, when the lookup itself fails", async () => {
    // A DB that cannot answer must not be reported as "your code is invalid":
    // the order POST would still honour the code, and the client would have
    // dropped it. 5xx means "unknown, retry".
    findPromoMock.mockRejectedValueOnce(new Error("mongo unreachable"));
    const res = await post({ code: "AUGUST2026", subtotal: 18.95 });
    expect(res.status).toBe(503);
    const body: unknown = await res.json();
    expect(body).not.toMatchObject({ valid: false });
  });
});
