import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { Prisma, type PromoCode } from "@prisma/client";

/**
 * The order POST's promo composition: which collection it reads, when the
 * single-use claim happens relative to the order row, and what it does on
 * every path that does not end in a 201. The stores themselves are mocked —
 * their real behaviour is proven in `lib/promoStore.test.ts` against a real
 * MongoDB — while `lib/pricing` and `lib/promo` run for real, so the money
 * and validity seams here are the ones production uses.
 */
vi.mock("@/lib/requireSameOrigin", () => ({ isSameOrigin: () => true }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIp: () => "203.0.113.1",
  retryAfterSeconds: () => 1,
  orderRateLimit: {
    limit: vi.fn(async () => ({
      success: true,
      limit: 5,
      remaining: 4,
      reset: Date.now() + 60_000,
    })),
  },
}));
vi.mock("@/lib/orderingStatus", () => ({
  getOrderingAvailability: vi.fn(async () => ({ accepting: true })),
}));
vi.mock("@/lib/menuStore", () => ({ getMenuItems: vi.fn() }));
vi.mock("@/lib/orderStore", () => ({ createOrder: vi.fn() }));
vi.mock("@/lib/promoStore", () => ({
  findPromoByCode: vi.fn(),
  claimSingleUse: vi.fn(),
  releaseSingleUseByClaimToken: vi.fn(),
  stampRedeemedOrderCode: vi.fn(),
  recordSeasonalRedemption: vi.fn(),
}));

import { getMenuItems } from "@/lib/menuStore";
import { createOrder } from "@/lib/orderStore";
import {
  claimSingleUse,
  findPromoByCode,
  recordSeasonalRedemption,
  releaseSingleUseByClaimToken,
  stampRedeemedOrderCode,
} from "@/lib/promoStore";
import type { MenuItem, Order } from "@/lib/types";
import { POST } from "./route";

const getMenuItemsMock = vi.mocked(getMenuItems);
const createOrderMock = vi.mocked(createOrder);
const findPromoMock = vi.mocked(findPromoByCode);
const claimMock = vi.mocked(claimSingleUse);
const releaseMock = vi.mocked(releaseSingleUseByClaimToken);
const stampMock = vi.mocked(stampRedeemedOrderCode);
const seasonalMock = vi.mocked(recordSeasonalRedemption);

const plate: MenuItem = {
  id: "plate",
  categoryId: "pho",
  name: "Plate",
  description: "",
  price: 18.95,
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

function placedOrder(): Order {
  return {
    id: "K7XD9A",
    createdAt: "2026-08-20T00:00:00.000Z",
    items: [],
    pickupDetails: {
      name: "Thi",
      phone: "+14169671111",
      pickupTimeOption: "asap",
    },
    paymentMethod: "pay_in_person",
    paymentStatus: "unpaid",
    orderStatus: "new",
    source: "website",
    viewToken: "ab".repeat(16),
    totals: { subtotal: 18.95, discount: 0, tax: 2.47, total: 21.42 },
  };
}

function post(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost:3000/api/order", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

function payload(promo?: { promoCode: string; promoPercent: number }) {
  return {
    items: [{ menuItemId: "plate", quantity: 1 }],
    pickupDetails: {
      name: "Thi",
      phone: "416 967 1111",
      pickupTimeOption: "asap",
    },
    ...promo,
  };
}

function prismaDuplicate(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("duplicate orderCode", {
    code: "P2002",
    clientVersion: "6.19.2",
  });
}

describe("POST /api/order — promo composition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getMenuItemsMock.mockResolvedValue([plate]);
    createOrderMock.mockResolvedValue(placedOrder());
    releaseMock.mockResolvedValue(true);
    stampMock.mockResolvedValue(true);
    seasonalMock.mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("places a promo-free order without reading the PromoCode collection", async () => {
    const res = await post(payload());
    expect(res.status).toBe(201);
    // The hard constraint: the plain order path must not be able to inherit
    // the promo path's failure modes.
    expect(findPromoMock).not.toHaveBeenCalled();
    expect(claimMock).not.toHaveBeenCalled();
    expect(seasonalMock).not.toHaveBeenCalled();
    const input = createOrderMock.mock.calls[0][0];
    expect(input.subtotal).toBe(18.95);
    expect(input.discount).toBe(0);
    expect(input.total).toBe(21.42);
    expect(input.promoCode).toBeUndefined();
    expect(input.promoPercent).toBeUndefined();
  });

  it("applies a seasonal code and counts the redemption after the order exists", async () => {
    findPromoMock.mockResolvedValueOnce(promoRow());
    const res = await post(
      payload({ promoCode: "august-2026", promoPercent: 10 }),
    );
    expect(res.status).toBe(201);
    // Looked up in canonical form (uppercase, dashes stripped).
    expect(findPromoMock).toHaveBeenCalledWith("AUGUST2026");
    expect(claimMock).not.toHaveBeenCalled();
    const input = createOrderMock.mock.calls[0][0];
    expect(input.subtotal).toBe(18.95);
    expect(input.discount).toBe(1.9);
    expect(input.tax).toBe(2.22);
    expect(input.total).toBe(19.27);
    expect(input.promoCode).toBe("AUGUST2026");
    expect(input.promoPercent).toBe(10);
    expect(seasonalMock).toHaveBeenCalledTimes(1);
    expect(seasonalMock.mock.calls[0][0]).toBe("AUGUST2026");
    expect(seasonalMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      createOrderMock.mock.invocationCallOrder[0],
    );
  });

  it("rejects an echo that no longer matches the row instead of re-pricing silently", async () => {
    findPromoMock.mockResolvedValueOnce(promoRow({ percent: 15 }));
    const res = await post(
      payload({ promoCode: "AUGUST2026", promoPercent: 10 }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "PROMO_CHANGED",
      percent: 15,
      // The row's current minimum rides along so the client's local gate is
      // refreshed with truth, never left on the cache from apply time.
      minSubtotal: null,
    });
    expect(claimMock).not.toHaveBeenCalled();
    expect(createOrderMock).not.toHaveBeenCalled();
  });

  it("burns a single-use code before the order code is minted, then stamps it", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    const res = await post(
      payload({ promoCode: "GC-7K2M-9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(201);
    expect(claimMock).toHaveBeenCalledTimes(1);
    expect(claimMock.mock.calls[0][0]).toBe("GC7K2M9XPQ");
    // The claim runs BEFORE the create retry loop (the orderCode it would
    // otherwise reference does not exist yet).
    expect(claimMock.mock.invocationCallOrder[0]).toBeLessThan(
      createOrderMock.mock.invocationCallOrder[0],
    );
    // Crypto-random nonce, never Math.random.
    const token = claimMock.mock.calls[0][1];
    expect(token).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(stampMock).toHaveBeenCalledWith(token, "K7XD9A");
    expect(seasonalMock).not.toHaveBeenCalled();
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("mints a fresh claim token per request", async () => {
    findPromoMock.mockResolvedValue(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValue("claimed");
    await post(payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }));
    await post(payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }));
    expect(claimMock.mock.calls[0][1]).not.toBe(claimMock.mock.calls[1][1]);
  });

  it("never places the order when the claim is lost to another customer", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("lost");
    const res = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "PROMO_INVALID",
      message: "That promo code is no longer available.",
    });
    expect(createOrderMock).not.toHaveBeenCalled();
    // Nothing was burned, so nothing may be released.
    expect(releaseMock).not.toHaveBeenCalled();
  });

  it("releases the claim when every order code collides", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    createOrderMock.mockRejectedValue(prismaDuplicate());
    const res = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(503);
    expect(createOrderMock).toHaveBeenCalledTimes(3);
    expect(releaseMock).toHaveBeenCalledWith(claimMock.mock.calls[0][1]);
  });

  it("releases the claim when createOrder throws", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    createOrderMock.mockRejectedValue(new Error("connection pool closed"));
    const res = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(500);
    expect(releaseMock).toHaveBeenCalledWith(claimMock.mock.calls[0][1]);
  });

  it("still answers 500 when the release itself fails", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    createOrderMock.mockRejectedValue(new Error("connection pool closed"));
    releaseMock.mockRejectedValueOnce(new Error("mongo unreachable"));
    const res = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(500);
    const logged = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(logged).toMatch(/release-FAILED/);
  });

  it("answers one generic message for every dead code, leaking no reason", async () => {
    const cases: Array<[string, PromoCode | null]> = [
      ["unknown", null],
      ["inactive", promoRow({ active: false })],
      ["expired", promoRow({ expiresAt: new Date("2020-01-01T00:00:00Z") })],
      ["not started", promoRow({ startsAt: new Date("2999-01-01T00:00:00Z") })],
      ["below min", promoRow({ minSubtotal: 25 })],
      [
        "already used",
        promoRow({ kind: "single_use", redeemedAt: new Date() }),
      ],
    ];
    for (const [label, row] of cases) {
      vi.clearAllMocks();
      createOrderMock.mockResolvedValue(placedOrder());
      findPromoMock.mockResolvedValueOnce(row);
      const res = await post(
        payload({ promoCode: "AUGUST2026", promoPercent: 10 }),
      );
      expect(res.status, label).toBe(400);
      const body: unknown = await res.json();
      expect(body, label).toEqual({
        error: "PROMO_INVALID",
        message: "That promo code is no longer available.",
      });
      // Oracle parity with /api/order/promo-check: the customer must not be
      // able to tell a dead code from a wrong one, or learn the minimum.
      expect(JSON.stringify(body), label).not.toMatch(/expired|used|25|min/i);
      expect(claimMock, label).not.toHaveBeenCalled();
      expect(createOrderMock, label).not.toHaveBeenCalled();
    }
  });

  it("a dead code with a WRONG echo is still just dead — PROMO_CHANGED must never fire first", async () => {
    // Validator finding (S3): with the echo check ahead of the redeemability
    // gate, one wrong-percent request became an existence-and-percent oracle
    // over dead codes, and an expired-but-edited code sent the client into a
    // re-present → reject dead end. PROMO_CHANGED is only for LIVE codes.
    const cases: Array<[string, PromoCode]> = [
      ["inactive", promoRow({ active: false, percent: 15 })],
      [
        "expired",
        promoRow({ expiresAt: new Date("2020-01-01T00:00:00Z"), percent: 15 }),
      ],
      [
        "already used",
        promoRow({ kind: "single_use", redeemedAt: new Date(), percent: 15 }),
      ],
    ];
    for (const [label, row] of cases) {
      vi.clearAllMocks();
      createOrderMock.mockResolvedValue(placedOrder());
      findPromoMock.mockResolvedValueOnce(row);
      const res = await post(
        payload({ promoCode: "AUGUST2026", promoPercent: 10 }),
      );
      expect(res.status, label).toBe(400);
      expect(await res.json(), label).toEqual({
        error: "PROMO_INVALID",
        message: "That promo code is no longer available.",
      });
      expect(claimMock, label).not.toHaveBeenCalled();
    }
  });

  it("rejects a code that cannot be canonicalized without touching the store", async () => {
    const res = await post(
      payload({ promoCode: "not a code!", promoPercent: 10 }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "PROMO_INVALID",
      message: "That promo code is no longer available.",
    });
    expect(findPromoMock).not.toHaveBeenCalled();
    expect(createOrderMock).not.toHaveBeenCalled();
  });

  it("rejects half a promo pair at the schema, before any promo work", async () => {
    const res = await post({
      ...payload(),
      promoCode: "AUGUST2026",
    });
    expect(res.status).toBe(400);
    expect(findPromoMock).not.toHaveBeenCalled();
    expect(createOrderMock).not.toHaveBeenCalled();
  });

  // Security round 2026-12-20. A cart the server cannot price used to answer
  // PROMO_INVALID for an unknown code and the pricing error for a code that
  // exists in ANY state — an existence oracle that never created an order.
  it("an unpriceable cart answers the same whether the code is unknown, malformed, dead or live", async () => {
    const unpriceable = (promoCode: string) => ({
      ...payload({ promoCode, promoPercent: 10 }),
      items: [{ menuItemId: "no-such-item", quantity: 1 }],
    });
    // `undefined` = the store is never asked (a malformed code stops earlier).
    const cases: Array<[string, string, PromoCode | null | undefined]> = [
      ["unknown", "NOSUCHCODE", null],
      ["malformed", "not a code!", undefined],
      ["live", "AUGUST2026", promoRow()],
      ["switched off", "AUGUST2026", promoRow({ active: false })],
      [
        "used single-use",
        "GC7K2M9XPQ",
        promoRow({
          code: "GC7K2M9XPQ",
          kind: "single_use",
          redeemedAt: new Date("2026-08-02T00:00:00Z"),
        }),
      ],
    ];
    const answers: string[] = [];
    for (const [label, code, row] of cases) {
      if (row !== undefined) findPromoMock.mockResolvedValueOnce(row);
      const res = await post(unpriceable(code));
      answers.push(`${res.status} ${JSON.stringify(await res.json())}`);
      expect(claimMock, label).not.toHaveBeenCalled();
      expect(createOrderMock, label).not.toHaveBeenCalled();
    }
    expect(new Set(answers).size, answers.join("\n")).toBe(1);
  });

  /** A promise the test settles by hand, to see what the route waits for. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  // Un-awaited work can be frozen by a serverless host once the response is
  // sent. The stamp links the code to its order (the staff-cancel release
  // keys on it); the counter is the owner's "times used".
  it("does not answer until the single-use stamp has landed", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    const stamp = deferred<boolean>();
    stampMock.mockReturnValueOnce(stamp.promise);

    let answered = false;
    const pending = post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    ).then((res) => {
      answered = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(answered).toBe(false);

    stamp.resolve(true);
    expect((await pending).status).toBe(201);
  });

  it("does not answer until the seasonal redemption has been counted", async () => {
    findPromoMock.mockResolvedValueOnce(promoRow());
    const counted = deferred<void>();
    seasonalMock.mockReturnValueOnce(counted.promise);

    let answered = false;
    const pending = post(
      payload({ promoCode: "AUGUST2026", promoPercent: 10 }),
    ).then((res) => {
      answered = true;
      return res;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(answered).toBe(false);

    counted.resolve();
    expect((await pending).status).toBe(201);
  });

  it("still answers 201 when the stamp or the count fails — the order exists", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockResolvedValueOnce("claimed");
    stampMock.mockRejectedValueOnce(new Error("mongo unreachable"));
    const stamped = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(stamped.status).toBe(201);
    // The order was placed, so the claim must NOT be released.
    expect(releaseMock).not.toHaveBeenCalled();

    findPromoMock.mockResolvedValueOnce(promoRow());
    seasonalMock.mockRejectedValueOnce(new Error("mongo unreachable"));
    const counted = await post(
      payload({ promoCode: "AUGUST2026", promoPercent: 10 }),
    );
    expect(counted.status).toBe(201);
  });

  // The claim can land in the database and still throw here (reply lost on a
  // socket reset). The token has to be known to the release before the call.
  it("releases the claim when the claim call itself throws", async () => {
    findPromoMock.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    claimMock.mockRejectedValueOnce(new Error("socket reset"));
    const res = await post(
      payload({ promoCode: "GC7K2M9XPQ", promoPercent: 10 }),
    );
    expect(res.status).toBe(500);
    expect(createOrderMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledWith(claimMock.mock.calls[0][1]);
  });
});
