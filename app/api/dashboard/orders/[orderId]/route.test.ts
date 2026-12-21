import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { PromoCode } from "@prisma/client";

/**
 * The status route's promo lifecycle (plan §"Claim protocol" 6–7): what a
 * landed cancel gives back, what a reopen re-claims, and — the part that
 * matters most — everything the route must NOT touch when the write never
 * landed or the order carried no code at all.
 *
 * The stores are mocked; their real behaviour is proven against a real MongoDB
 * in `lib/promoStore.test.ts`. `lib/promo` runs for real, so the codes these
 * audit lines name are formatted the way the dashboard formats them.
 */
vi.mock("@/lib/requireSameOrigin", () => ({ isSameOrigin: () => true }));
vi.mock("@/lib/requireDashboardSession", () => ({
  requireDashboardApi: vi.fn(async () => undefined),
}));
vi.mock("@/lib/rateLimit", () => ({
  dashboardRateLimitKey: vi.fn(async () => "sess:abc123"),
  retryAfterSeconds: () => 1,
  dashboardReadRateLimit: {
    limit: vi.fn(async () => ({
      success: true,
      limit: 120,
      remaining: 119,
      reset: Date.now() + 60_000,
    })),
  },
  dashboardWriteRateLimit: {
    limit: vi.fn(async () => ({
      success: true,
      limit: 60,
      remaining: 59,
      reset: Date.now() + 60_000,
    })),
  },
}));
// Partial mock: `OrderStatusConflictError` stays the REAL class, because the
// route's 409 branch is an `instanceof` check — a look-alike would prove
// nothing about the conflict it actually catches.
vi.mock("@/lib/orderStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/orderStore")>();
  return { ...actual, getOrderById: vi.fn(), updateOrder: vi.fn() };
});
vi.mock("@/lib/promoStore", () => ({
  findPromoByCode: vi.fn(),
  claimSingleUse: vi.fn(),
  releaseSingleUseByOrderCode: vi.fn(),
  stampRedeemedOrderCode: vi.fn(),
}));
vi.mock("@/lib/promoAudit", () => ({ appendPromoAudit: vi.fn() }));

import {
  getOrderById,
  OrderStatusConflictError,
  updateOrder,
} from "@/lib/orderStore";
import { appendPromoAudit } from "@/lib/promoAudit";
import {
  claimSingleUse,
  findPromoByCode,
  releaseSingleUseByOrderCode,
  stampRedeemedOrderCode,
} from "@/lib/promoStore";
import type { Order } from "@/lib/types";
import { PATCH } from "./route";

const ORDER_CODE = "K7XD9A";
const CODE = "GC7K2M9XPQ";
const SHOWN = "GC-7K2M-9XPQ";
const ACTOR = "sess:abc123";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const getOrderMock = vi.mocked(getOrderById);
const updateOrderMock = vi.mocked(updateOrder);
const auditMock = vi.mocked(appendPromoAudit);
const promo = {
  find: vi.mocked(findPromoByCode),
  claim: vi.mocked(claimSingleUse),
  release: vi.mocked(releaseSingleUseByOrderCode),
  stamp: vi.mocked(stampRedeemedOrderCode),
};

function order(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_CODE,
    createdAt: "2026-08-20T00:00:00.000Z",
    items: [],
    pickupDetails: {
      name: "Thi",
      phone: "+14169671111",
      pickupTimeOption: "asap",
    },
    paymentMethod: "pay_in_person",
    paymentStatus: "unpaid",
    orderStatus: "cancelled",
    source: "website",
    promoCode: CODE,
    promoPercent: 10,
    totals: { subtotal: 18.95, discount: 1.9, tax: 2.22, total: 19.27 },
    ...overrides,
  };
}

function promoRow(overrides: Partial<PromoCode> = {}): PromoCode {
  return {
    id: "0123456789abcdef01234567",
    code: CODE,
    label: null,
    percent: 10,
    kind: "single_use",
    active: true,
    minSubtotal: null,
    startsAt: null,
    expiresAt: null,
    redeemedAt: null,
    claimToken: null,
    redeemedByOrderCode: null,
    timesRedeemed: 1,
    lastRedeemedAt: null,
    createdAt: new Date("2026-08-01T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    ...overrides,
  };
}

function patch(body: Record<string, unknown>) {
  return PATCH(
    new NextRequest(
      `http://localhost:3000/api/dashboard/orders/${ORDER_CODE}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),
    { params: Promise.resolve({ orderId: ORDER_CODE }) },
  );
}

/** No promo row was read, written, or logged on this path. */
function expectPromoUntouched() {
  for (const [name, mock] of Object.entries(promo)) {
    expect(mock, name).not.toHaveBeenCalled();
  }
  expect(auditMock, "audit").not.toHaveBeenCalled();
}

function loggedErrors(): string {
  return vi
    .mocked(console.error)
    .mock.calls.map((c) => String(c[0]))
    .join("\n");
}

describe("PATCH /api/dashboard/orders/[orderId] — promo lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` forgets calls but KEEPS queued `…Once` values, so one
    // test that never consumed its queue would feed the next one. These are
    // the mocks the tests queue against, so they are reset outright.
    for (const mock of [
      getOrderMock,
      updateOrderMock,
      auditMock,
      ...Object.values(promo),
    ]) {
      mock.mockReset();
    }
    auditMock.mockResolvedValue(undefined);
    promo.release.mockResolvedValue(true);
    promo.stamp.mockResolvedValue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("gives the one-time code back when a cancel lands", async () => {
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    expect(res.status).toBe(200);
    expect(promo.release).toHaveBeenCalledWith(ORDER_CODE);
    // The release already answered "yes" — no PromoCode read is needed to
    // know what happened.
    expect(promo.find).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0]).toEqual({
      action: "released",
      summary: `released ${SHOWN} — order ${ORDER_CODE} was cancelled`,
      actor: ACTOR,
    });
  });

  it("cancels a promo-less order without reading the PromoCode collection", async () => {
    updateOrderMock.mockResolvedValueOnce(
      order({
        orderStatus: "cancelled",
        promoCode: undefined,
        promoPercent: undefined,
        totals: { subtotal: 18.95, discount: 0, tax: 2.47, total: 21.42 },
      }),
    );

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    expect(res.status).toBe(200);
    expectPromoUntouched();
  });

  it("touches nothing when the status change loses the compare-and-set", async () => {
    updateOrderMock.mockRejectedValueOnce(
      new OrderStatusConflictError(order({ orderStatus: "completed" })),
    );

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    // The cancel never landed, so the code was never given back — a release
    // here would hand a live one-time code to a customer whose order is
    // still standing.
    expect(res.status).toBe(409);
    expectPromoUntouched();
  });

  it("touches nothing when the order does not exist", async () => {
    updateOrderMock.mockResolvedValueOnce(undefined);

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    expect(res.status).toBe(404);
    expectPromoUntouched();
  });

  it("audits a release that found nothing when the code was single-use", async () => {
    // The S2 note: the post-create stamp never landed, so the row is burned
    // but not linked — only the staff release button can free it now.
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));
    promo.release.mockResolvedValueOnce(false);
    promo.find.mockResolvedValueOnce(
      promoRow({ redeemedAt: new Date("2026-08-20T00:00:00Z") }),
    );

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    expect(res.status).toBe(200);
    expect(promo.find).toHaveBeenCalledWith(CODE);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0].action).toBe("release_failed");
    expect(auditMock.mock.calls[0][0].summary).toContain(SHOWN);
    expect(auditMock.mock.calls[0][0].summary).toContain(ORDER_CODE);
    expect(loggedErrors()).toMatch(
      `[promo] cancel-release found nothing to release order=${ORDER_CODE}`,
    );
  });

  it("stays silent when the cancelled order used a seasonal code", async () => {
    updateOrderMock.mockResolvedValueOnce(
      order({ orderStatus: "cancelled", promoCode: "AUGUST2026" }),
    );
    promo.release.mockResolvedValueOnce(false);
    promo.find.mockResolvedValueOnce(
      promoRow({ code: "AUGUST2026", kind: "seasonal" }),
    );

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    expect(res.status).toBe(200);
    // Seasonal codes never burn: the release is a no-op write and there is
    // nothing to report to staff.
    expect(auditMock).not.toHaveBeenCalled();
    expect(loggedErrors()).not.toMatch(/cancel-release/);
  });

  it("re-claims and re-stamps the code when a cancelled order is reopened", async () => {
    updateOrderMock.mockResolvedValueOnce(
      order({ orderStatus: "acknowledged" }),
    );
    promo.find.mockResolvedValueOnce(promoRow());
    promo.claim.mockResolvedValueOnce("claimed");

    const res = await patch({
      orderStatus: "acknowledged",
      expectedStatus: "cancelled",
    });

    expect(res.status).toBe(200);
    expect(promo.claim).toHaveBeenCalledTimes(1);
    expect(promo.claim.mock.calls[0][0]).toBe(CODE);
    const token = promo.claim.mock.calls[0][1];
    expect(token).toMatch(UUID);
    expect(promo.claim.mock.calls[0][2]).toBeInstanceOf(Date);
    expect(promo.stamp).toHaveBeenCalledWith(token, ORDER_CODE);
    expect(promo.release).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0]).toEqual({
      action: "reclaimed",
      summary: `re-claimed ${SHOWN} for reopened order ${ORDER_CODE}`,
      actor: ACTOR,
    });
    // Money is an immutable snapshot: the reopen wrote the status and nothing
    // else, and no second order write happened behind it.
    expect(updateOrderMock).toHaveBeenCalledTimes(1);
    expect(updateOrderMock.mock.calls[0][1]).toEqual({
      orderStatus: "acknowledged",
    });
  });

  it("reopening an order that used a SEASONAL code claims nothing and stays audit-silent", async () => {
    // S8+S9 validator MINOR-3: without this pin, loosening the kind gate left
    // the suite green while a seasonal reopen fabricated a
    // reopen_reclaim_failed line (claimSingleUse's own filter answers "lost").
    updateOrderMock.mockResolvedValueOnce(
      order({ orderStatus: "acknowledged" }),
    );
    promo.find.mockResolvedValueOnce(promoRow({ kind: "seasonal" }));

    const res = await patch({
      orderStatus: "acknowledged",
      expectedStatus: "cancelled",
    });

    expect(res.status).toBe(200);
    expect(promo.claim).not.toHaveBeenCalled();
    expect(promo.stamp).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("keeps the discount and audits when the re-claim is lost", async () => {
    updateOrderMock.mockResolvedValueOnce(
      order({ orderStatus: "acknowledged" }),
    );
    promo.find.mockResolvedValueOnce(promoRow());
    promo.claim.mockResolvedValueOnce("lost");

    const res = await patch({
      orderStatus: "acknowledged",
      expectedStatus: "cancelled",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.order.totals).toEqual({
      subtotal: 18.95,
      discount: 1.9,
      tax: 2.22,
      total: 19.27,
    });
    expect(promo.stamp).not.toHaveBeenCalled();
    expect(updateOrderMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0].action).toBe("reopen_reclaim_failed");
    expect(auditMock.mock.calls[0][0].summary).toContain(SHOWN);
    expect(auditMock.mock.calls[0][0].summary).toContain(ORDER_CODE);
    expect(loggedErrors()).toMatch(
      `[promo] reopen-reclaim lost code=${CODE} order=${ORDER_CODE}`,
    );
  });

  it("does not re-claim a code the cancel never managed to release", async () => {
    updateOrderMock.mockResolvedValueOnce(
      order({ orderStatus: "acknowledged" }),
    );
    promo.find.mockResolvedValueOnce(
      promoRow({
        redeemedAt: new Date("2026-08-20T00:00:00Z"),
        redeemedByOrderCode: ORDER_CODE,
      }),
    );

    const res = await patch({
      orderStatus: "acknowledged",
      expectedStatus: "cancelled",
    });

    expect(res.status).toBe(200);
    // The row is still burned for THIS order: nothing to claim, nothing lost,
    // and no alarming audit line for staff to chase.
    expect(promo.claim).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("leaves the promo row alone on an ordinary forward transition", async () => {
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "ready" }));

    const res = await patch({
      orderStatus: "ready",
      expectedStatus: "acknowledged",
    });

    expect(res.status).toBe(200);
    expectPromoUntouched();
  });

  it("does nothing when an already-cancelled order is cancelled again", async () => {
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "cancelled",
    });

    expect(res.status).toBe(200);
    expectPromoUntouched();
  });

  it("reads the prior status when the caller sends no compare-and-set guard", async () => {
    getOrderMock.mockResolvedValueOnce(order({ orderStatus: "ready" }));
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));

    const res = await patch({ orderStatus: "cancelled" });

    expect(res.status).toBe(200);
    expect(getOrderMock).toHaveBeenCalledWith(ORDER_CODE);
    // The prior status has to be read BEFORE the write overwrites it.
    expect(getOrderMock.mock.invocationCallOrder[0]).toBeLessThan(
      updateOrderMock.mock.invocationCallOrder[0],
    );
    expect(promo.release).toHaveBeenCalledWith(ORDER_CODE);
  });

  it("spends no extra read on an edit that changes no status", async () => {
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "ready" }));

    const res = await patch({ staffNote: "extra chili" });

    expect(res.status).toBe(200);
    expect(getOrderMock).not.toHaveBeenCalled();
    expectPromoUntouched();
  });

  it("a note-only edit on an ALREADY-cancelled order moves no promo state", async () => {
    // S8+S9 validator MINOR-1: with no status in the body, priorStatus stays
    // undefined and the cancel hook saw "cancelled, previously not-cancelled" —
    // firing a release (and fabricating a release_failed goose-chase) on a
    // request that landed no transition at all.
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));

    const res = await patch({ staffNote: "customer called" });

    expect(res.status).toBe(200);
    expectPromoUntouched();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("still reports the status change when the promo work throws", async () => {
    updateOrderMock.mockResolvedValueOnce(order({ orderStatus: "cancelled" }));
    promo.release.mockRejectedValueOnce(new Error("mongo unreachable"));

    const res = await patch({
      orderStatus: "cancelled",
      expectedStatus: "ready",
    });

    // The staff already saw the order cancel; a promo failure may cost a log
    // line, never the response.
    expect(res.status).toBe(200);
    expect((await res.json()).order.orderStatus).toBe("cancelled");
    expect(loggedErrors()).toMatch(/lifecycle hook failed/);
  });
});
