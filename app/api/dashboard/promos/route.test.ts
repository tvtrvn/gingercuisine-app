import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type { PromoCode } from "@prisma/client";

/**
 * The dashboard promo API: the menu-route preamble on every mutating method,
 * the create-vs-generate split, the P2002 duplicate answer, the staff release
 * button, and — the part nothing else in the suite covers — the Toronto DAY →
 * UTC INSTANT conversion that happens at this write boundary and nowhere else.
 *
 * `lib/promoStore` and `lib/promoAudit` are mocked (their real behaviour is
 * proven against a real MongoDB in `lib/promoStore.test.ts` and against a
 * stand-in settings row in `lib/promoAudit.test.ts`), while `lib/promo` and
 * `lib/hours` run for real — so canonicalization and the timezone machinery
 * here are the ones production uses.
 */
vi.mock("@/lib/requireSameOrigin", () => ({ isSameOrigin: vi.fn(() => true) }));
vi.mock("@/lib/requireDashboardSession", () => ({
  requireDashboardApi: vi.fn(async () => undefined),
}));
vi.mock("@/lib/rateLimit", () => ({
  dashboardRateLimitKey: vi.fn(async () => "sess:abc123"),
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
  retryAfterSeconds: () => 42,
}));
vi.mock("@/lib/promoAudit", () => ({ appendPromoAudit: vi.fn(async () => {}) }));
vi.mock("@/lib/promoStore", () => {
  // The route maps this class to a 409. The real one is thrown by the real
  // store when Mongo's unique index rejects a duplicate (proven in
  // lib/promoStore.test.ts); this stand-in is what makes `instanceof` line up
  // with the mocked module.
  class PromoCodeExistsError extends Error {
    constructor(public readonly code: string) {
      super(`A promo code "${code}" already exists`);
      this.name = "PromoCodeExistsError";
    }
  }
  return {
    PromoCodeExistsError,
    listPromos: vi.fn(),
    createSeasonalPromo: vi.fn(),
    generateSingleUsePromo: vi.fn(),
    updatePromo: vi.fn(),
    deletePromo: vi.fn(),
    findPromoById: vi.fn(),
    releaseSingleUseById: vi.fn(),
  };
});

import { appendPromoAudit } from "@/lib/promoAudit";
import {
  createSeasonalPromo,
  deletePromo,
  findPromoById,
  generateSingleUsePromo,
  listPromos,
  PromoCodeExistsError,
  releaseSingleUseById,
  updatePromo,
} from "@/lib/promoStore";
import {
  dashboardReadRateLimit,
  dashboardWriteRateLimit,
} from "@/lib/rateLimit";
import { requireDashboardApi } from "@/lib/requireDashboardSession";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import { DELETE, GET, PATCH, POST } from "./route";

const ACTOR = "sess:abc123";
const ID = "0123456789abcdef01234567";

const auditMock = vi.mocked(appendPromoAudit);
const sameOriginMock = vi.mocked(isSameOrigin);
const sessionMock = vi.mocked(requireDashboardApi);
const readLimitMock = vi.mocked(dashboardReadRateLimit.limit);
const writeLimitMock = vi.mocked(dashboardWriteRateLimit.limit);
const store = {
  listPromos: vi.mocked(listPromos),
  createSeasonalPromo: vi.mocked(createSeasonalPromo),
  generateSingleUsePromo: vi.mocked(generateSingleUsePromo),
  updatePromo: vi.mocked(updatePromo),
  deletePromo: vi.mocked(deletePromo),
  findPromoById: vi.mocked(findPromoById),
  releaseSingleUseById: vi.mocked(releaseSingleUseById),
};

function promoRow(overrides: Partial<PromoCode> = {}): PromoCode {
  return {
    id: ID,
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

function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost:3000/api/dashboard/promos", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const get = () => GET(request("GET"));
const post = (body: unknown) => POST(request("POST", body));
const patch = (body: unknown) => PATCH(request("PATCH", body));
const del = (body: unknown) => DELETE(request("DELETE", body));

/** Nothing in the collection was read or written on this path. */
function expectStoreUntouched() {
  for (const [name, mock] of Object.entries(store)) {
    expect(mock, name).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/dashboard/promos", () => {
  it("returns every code for the table, uncacheable", async () => {
    const rows = [promoRow(), promoRow({ id: "b", code: "SEPT2026" })];
    store.listPromos.mockResolvedValueOnce(rows);

    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).promos).toHaveLength(2);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("never puts the claim secret on the wire", async () => {
    // `claimToken` releases someone else's claim. The dashboard has always
    // dropped it client-side (`toPromoRow`); it no longer leaves the server.
    store.listPromos.mockResolvedValueOnce([
      promoRow({
        kind: "single_use",
        code: "GC7K2M9XPQ",
        claimToken: "5f7c1e2a-secret-claim-token",
        redeemedAt: new Date("2026-08-20T00:00:00Z"),
        redeemedByOrderCode: "K7XD9A",
      }),
    ]);

    const res = await get();
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain("secret-claim-token");
    expect(Object.keys(body.promos[0])).not.toContain("claimToken");
    // …and the row the table actually renders arrives intact.
    expect(body.promos[0]).toMatchObject({
      id: ID,
      code: "GC7K2M9XPQ",
      kind: "single_use",
      percent: 10,
      active: true,
      redeemedAt: "2026-08-20T00:00:00.000Z",
      redeemedByOrderCode: "K7XD9A",
      timesRedeemed: 0,
    });
  });

  it("401s without a staff session, before reading anything", async () => {
    sessionMock.mockResolvedValueOnce(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await get();
    expect(res.status).toBe(401);
    expect(readLimitMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("429s on the READ limiter, not the write one", async () => {
    readLimitMock.mockResolvedValueOnce({
      success: false,
      limit: 120,
      remaining: 0,
      reset: Date.now() + 42_000,
    });
    const res = await get();
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(writeLimitMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("500s (without a body of rows) when the store cannot answer", async () => {
    store.listPromos.mockRejectedValueOnce(new Error("mongo unreachable"));
    const res = await get();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to load promo codes." });
  });
});

// The five-step preamble, asserted identically for every mutating method:
// same-origin → session → actor → write limit → Zod. Each step must run BEFORE
// the next one spends anything.
describe.each([
  ["POST", post, { mode: "create", code: "AUGUST2026", percent: 10 }],
  ["PATCH", patch, { action: "toggle", id: ID, active: false }],
  ["DELETE", del, { id: ID }],
] as const)("%s preamble", (_name, send, body) => {
  it("403s a cross-origin request before the session check", async () => {
    sameOriginMock.mockReturnValueOnce(false);
    const res = await send(body);
    expect(res.status).toBe(403);
    expect(sessionMock).not.toHaveBeenCalled();
    expect(writeLimitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("401s without a staff session before spending write limit", async () => {
    sessionMock.mockResolvedValueOnce(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await send(body);
    expect(res.status).toBe(401);
    expect(writeLimitMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("429s over the write limit, with Retry-After", async () => {
    writeLimitMock.mockResolvedValueOnce({
      success: false,
      limit: 60,
      remaining: 0,
      reset: Date.now() + 42_000,
    });
    const res = await send(body);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    expect(auditMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("400s a body the schema will not take, writing nothing", async () => {
    const res = await send({ nonsense: true });
    expect(res.status).toBe(400);
    expect(auditMock).not.toHaveBeenCalled();
    expectStoreUntouched();
  });

  it("keys the write limiter on the hashed session, not the raw cookie", async () => {
    // Whatever the store then does is beside the point: the limiter is spent
    // per staff session, before the body is even parsed.
    await send(body);
    expect(writeLimitMock).toHaveBeenCalledWith(ACTOR);
  });
});

describe("POST — create a seasonal code", () => {
  it("stores the canonical code and audits the creation", async () => {
    store.createSeasonalPromo.mockResolvedValueOnce(
      promoRow({ minSubtotal: 25 }),
    );

    const res = await post({
      mode: "create",
      code: " august-2026 ",
      label: "August promo",
      percent: 10,
      minSubtotal: 25,
    });

    expect(res.status).toBe(201);
    expect((await res.json()).promo.code).toBe("AUGUST2026");
    // Canonical form: the unique index is case-sensitive, so anything else
    // would create a second, invisible row.
    expect(store.createSeasonalPromo).toHaveBeenCalledWith({
      code: "AUGUST2026",
      label: "August promo",
      percent: 10,
      minSubtotal: 25,
      startsAt: undefined,
      expiresAt: undefined,
    });
    expect(store.generateSingleUsePromo).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "created",
        summary: "created AUGUST2026 — 10% off, minimum $25.00",
        actor: ACTOR,
      }),
    );
  });

  it("answers 409 with a plain-English duplicate message (P2002)", async () => {
    store.createSeasonalPromo.mockRejectedValueOnce(
      new PromoCodeExistsError("AUGUST2026"),
    );

    const res = await post({ mode: "create", code: "AUGUST2026", percent: 10 });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(
      'A promo code called "AUGUST2026" already exists. Pick a different code.',
    );
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("400s a code that cannot be canonicalized, without touching the store", async () => {
    const res = await post({ mode: "create", code: "!!! ???", percent: 10 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/letters and numbers/i);
    expect(store.createSeasonalPromo).not.toHaveBeenCalled();
  });

  it("500s on an unexpected store failure", async () => {
    store.createSeasonalPromo.mockRejectedValueOnce(new Error("mongo down"));
    const res = await post({ mode: "create", code: "AUGUST2026", percent: 10 });
    expect(res.status).toBe(500);
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("POST — generate a one-time code", () => {
  it("mints the code server-side and audits it in its readable form", async () => {
    store.generateSingleUsePromo.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use", percent: 20 }),
    );

    const res = await post({ mode: "generate", percent: 20, label: "Sorry" });

    expect(res.status).toBe(201);
    expect(store.generateSingleUsePromo).toHaveBeenCalledWith({
      percent: 20,
      label: "Sorry",
      expiresAt: undefined,
    });
    expect(store.createSeasonalPromo).not.toHaveBeenCalled();
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "generated",
        // Grouped form: the owner reads this one aloud over the phone.
        summary: "generated one-time code GC-7K2M-9XPQ — 20% off",
        actor: ACTOR,
      }),
    );
  });

  it("ignores a code the caller tries to choose for a generated promo", async () => {
    store.generateSingleUsePromo.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    await post({ mode: "generate", percent: 10, code: "FREEFOOD" });
    expect(store.generateSingleUsePromo).toHaveBeenCalledWith(
      expect.not.objectContaining({ code: "FREEFOOD" }),
    );
  });
});

describe("POST — Zod", () => {
  it.each([
    ["percent 0", { mode: "create", code: "A1", percent: 0 }],
    ["percent 101", { mode: "create", code: "A1", percent: 101 }],
    ["fractional percent", { mode: "create", code: "A1", percent: 10.5 }],
    ["no percent", { mode: "create", code: "A1" }],
    ["33-character code", { mode: "create", code: "A".repeat(33), percent: 10 }],
    ["empty code", { mode: "create", code: "", percent: 10 }],
    ["unknown mode", { mode: "import", code: "A1", percent: 10 }],
    ["no mode", { code: "A1", percent: 10 }],
    ["81-character label", { mode: "generate", percent: 10, label: "x".repeat(81) }],
    ["zero minimum", { mode: "create", code: "A1", percent: 10, minSubtotal: 0 }],
    [
      "minimum over the ceiling",
      { mode: "create", code: "A1", percent: 10, minSubtotal: 10_001 },
    ],
    [
      "day that isn't a date",
      { mode: "create", code: "A1", percent: 10, expiresAt: "08-31-2026" },
    ],
    [
      "day that doesn't exist",
      { mode: "create", code: "A1", percent: 10, expiresAt: "2026-02-30" },
    ],
    [
      "month 13",
      { mode: "create", code: "A1", percent: 10, expiresAt: "2026-13-01" },
    ],
    [
      "an instant where a day belongs",
      {
        mode: "create",
        code: "A1",
        percent: 10,
        expiresAt: "2026-08-31T23:59:59.999Z",
      },
    ],
  ])("400s %s", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expectStoreUntouched();
  });

  it("400s a window that runs backwards", async () => {
    const res = await post({
      mode: "create",
      code: "AUGUST2026",
      percent: 10,
      startsAt: "2026-09-01",
      expiresAt: "2026-08-31",
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(
      "The end date has to be on or after the start date.",
    );
    expectStoreUntouched();
  });

  it("accepts a one-day code (same start and end day)", async () => {
    // A daily code is start-of-day → end-of-SAME-day: 24 hours, not zero.
    store.createSeasonalPromo.mockResolvedValueOnce(promoRow());
    const res = await post({
      mode: "create",
      code: "TUESDAY",
      percent: 10,
      startsAt: "2026-08-31",
      expiresAt: "2026-08-31",
    });
    expect(res.status).toBe(201);
    expect(store.createSeasonalPromo).toHaveBeenCalledWith(
      expect.objectContaining({
        startsAt: new Date("2026-08-31T04:00:00.000Z"),
        expiresAt: new Date("2026-09-01T03:59:59.999Z"),
      }),
    );
  });
});

/**
 * THE WRITE BOUNDARY. The owner types a Toronto DAY; the row stores a UTC
 * INSTANT; every read path compares instants. These are the only assertions in
 * the suite that pin the arithmetic, so they name the exact instants.
 *
 * MUTATION GUARD: hardcoding a −4h (or −5h) offset passes one of these and
 * fails the other; dropping the end-of-day treatment fails all of them; using
 * the offset at the naive instant instead of re-deriving it fails the
 * DST-switch case.
 */
describe("Toronto day → UTC instant", () => {
  it("converts a summer window (EDT, UTC−4)", async () => {
    store.createSeasonalPromo.mockResolvedValueOnce(promoRow());
    await post({
      mode: "create",
      code: "SUMMER",
      percent: 10,
      startsAt: "2026-07-15",
      expiresAt: "2026-08-31",
    });
    expect(store.createSeasonalPromo).toHaveBeenCalledWith(
      expect.objectContaining({
        startsAt: new Date("2026-07-15T04:00:00.000Z"),
        // 23:59:59.999 on Aug 31 in Toronto is Sep 1 in UTC.
        expiresAt: new Date("2026-09-01T03:59:59.999Z"),
      }),
    );
  });

  it("converts a winter window (EST, UTC−5)", async () => {
    store.createSeasonalPromo.mockResolvedValueOnce(promoRow());
    await post({
      mode: "create",
      code: "WINTER",
      percent: 10,
      startsAt: "2026-01-15",
      expiresAt: "2026-02-28",
    });
    expect(store.createSeasonalPromo).toHaveBeenCalledWith(
      expect.objectContaining({
        startsAt: new Date("2026-01-15T05:00:00.000Z"),
        expiresAt: new Date("2026-03-01T04:59:59.999Z"),
      }),
    );
  });

  it("converts the spring-forward day, whose start and end sit on different offsets", async () => {
    // 2026-03-08: the day Toronto loses an hour. Midnight is still EST (−5),
    // the end of the same day is already EDT (−4) — one hardcoded offset
    // cannot produce both.
    store.createSeasonalPromo.mockResolvedValueOnce(promoRow());
    await post({
      mode: "create",
      code: "SPRINGFWD",
      percent: 10,
      startsAt: "2026-03-08",
      expiresAt: "2026-03-08",
    });
    expect(store.createSeasonalPromo).toHaveBeenCalledWith(
      expect.objectContaining({
        startsAt: new Date("2026-03-08T05:00:00.000Z"),
        expiresAt: new Date("2026-03-09T03:59:59.999Z"),
      }),
    );
  });

  it("gives a generated code the same end-of-day expiry", async () => {
    store.generateSingleUsePromo.mockResolvedValueOnce(
      promoRow({ code: "GC7K2M9XPQ", kind: "single_use" }),
    );
    await post({ mode: "generate", percent: 10, expiresAt: "2026-07-15" });
    expect(store.generateSingleUsePromo).toHaveBeenCalledWith(
      expect.objectContaining({
        expiresAt: new Date("2026-07-16T03:59:59.999Z"),
      }),
    );
  });

  it("mutating responses never put the claim secret on the wire either", async () => {
    // S8+S9 validator MINOR-2: the GET pin alone left the four mutating
    // shapes unpinned — editing a BURNED single-use row returns the row, and
    // an unprojected body would ship a LIVE claim token to the browser.
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow(),
      updated: promoRow({
        kind: "single_use",
        claimToken: "5f7c1e2a-secret-claim-token",
        redeemedAt: new Date("2026-08-20T00:00:00Z"),
        redeemedByOrderCode: "K7XD9A",
      }),
    });
    const res = await patch({ action: "edit", id: ID, patch: { percent: 20 } });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(JSON.stringify(body)).not.toContain("secret-claim-token");
    expect(Object.keys(body.promo)).not.toContain("claimToken");
  });

  it("converts an edited window through the same boundary", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow(),
      updated: promoRow(),
    });
    await patch({
      action: "edit",
      id: ID,
      patch: { startsAt: "2026-01-15", expiresAt: "2026-07-15" },
    });
    expect(store.updatePromo).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({
        startsAt: new Date("2026-01-15T05:00:00.000Z"),
        expiresAt: new Date("2026-07-16T03:59:59.999Z"),
      }),
    );
  });
});

describe("PATCH — edit", () => {
  it("passes only editable fields through and audits old → new", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow({ percent: 10, minSubtotal: null }),
      updated: promoRow({ percent: 15, minSubtotal: 25 }),
    });

    const res = await patch({
      action: "edit",
      id: ID,
      patch: { percent: 15, minSubtotal: 25 },
    });

    expect(res.status).toBe(200);
    expect((await res.json()).promo.percent).toBe(15);
    expect(store.updatePromo).toHaveBeenCalledWith(ID, {
      label: undefined,
      percent: 15,
      minSubtotal: 25,
      startsAt: undefined,
      expiresAt: undefined,
    });
    expect(auditMock).toHaveBeenCalledWith({
      action: "edited",
      summary: "AUGUST2026: Percent 10% → 15%, Minimum order none → $25.00",
      changes: [
        { label: "Percent", from: "10%", to: "15%" },
        { label: "Minimum order", from: "none", to: "$25.00" },
      ],
      actor: ACTOR,
    });
  });

  it("renders date changes as Toronto days, not raw instants", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow({ expiresAt: new Date("2026-09-01T03:59:59.999Z") }),
      updated: promoRow({ expiresAt: new Date("2026-10-01T03:59:59.999Z") }),
    });
    await patch({ action: "edit", id: ID, patch: { expiresAt: "2026-09-30" } });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        changes: [{ label: "Ends", from: "2026-08-31", to: "2026-09-30" }],
      }),
    );
  });

  it("clears a field when the patch says null", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow({ minSubtotal: 25 }),
      updated: promoRow({ minSubtotal: null }),
    });
    await patch({
      action: "edit",
      id: ID,
      patch: { minSubtotal: null, expiresAt: null },
    });
    expect(store.updatePromo).toHaveBeenCalledWith(
      ID,
      expect.objectContaining({ minSubtotal: null, expiresAt: null }),
    );
  });

  it("logs nothing when the save changed nothing", async () => {
    // Same rule menuStore applies: a panel opened and saved unchanged leaves no
    // noise in the history.
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow(),
      updated: promoRow(),
    });
    const res = await patch({ action: "edit", id: ID, patch: { percent: 10 } });
    expect(res.status).toBe(200);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("404s an id that no longer exists", async () => {
    store.updatePromo.mockResolvedValueOnce(null);
    const res = await patch({ action: "edit", id: ID, patch: { percent: 15 } });
    expect(res.status).toBe(404);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it.each([
    ["an empty patch", { action: "edit", id: ID, patch: {} }],
    ["percent 0", { action: "edit", id: ID, patch: { percent: 0 } }],
    ["percent 101", { action: "edit", id: ID, patch: { percent: 101 } }],
    ["a malformed id", { action: "edit", id: "nope", patch: { percent: 15 } }],
    [
      "a backwards window",
      {
        action: "edit",
        id: ID,
        patch: { startsAt: "2026-09-01", expiresAt: "2026-08-31" },
      },
    ],
  ])("400s %s", async (_label, body) => {
    const res = await patch(body);
    expect(res.status).toBe(400);
    expectStoreUntouched();
  });
});

describe("PATCH — toggle", () => {
  it("flips the switch and says so in the log", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow({ active: true }),
      updated: promoRow({ active: false }),
    });

    const res = await patch({ action: "toggle", id: ID, active: false });
    expect(res.status).toBe(200);
    // `active` only ever moves through this action, so one switch has one
    // meaning in the audit log.
    expect(store.updatePromo).toHaveBeenCalledWith(ID, { active: false });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "toggled",
        summary: "turned AUGUST2026 off",
        actor: ACTOR,
      }),
    );
  });

  it("logs nothing when the switch was already where it was pushed", async () => {
    store.updatePromo.mockResolvedValueOnce({
      previous: promoRow({ active: true }),
      updated: promoRow({ active: true }),
    });
    await patch({ action: "toggle", id: ID, active: true });
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("404s an id that no longer exists", async () => {
    store.updatePromo.mockResolvedValueOnce(null);
    const res = await patch({ action: "toggle", id: ID, active: false });
    expect(res.status).toBe(404);
  });
});

describe("PATCH — release", () => {
  const burned = promoRow({
    code: "GC7K2M9XPQ",
    kind: "single_use",
    redeemedAt: new Date("2026-08-20T18:00:00Z"),
    redeemedByOrderCode: "ABC234",
  });

  it("releases the code and records which order it had paid for", async () => {
    store.findPromoById.mockResolvedValueOnce(burned);
    store.releaseSingleUseById.mockResolvedValueOnce(true);

    const res = await patch({ action: "release", id: ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(store.releaseSingleUseById).toHaveBeenCalledWith(ID);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "released",
        summary:
          "released GC-7K2M-9XPQ for reuse (had been used on order ABC234)",
        actor: ACTOR,
      }),
    );
  });

  it("409s AND logs a release that matched no row", async () => {
    // `updateMany` count 0: already released, auto-released by a cancellation,
    // or seasonal. A release that did nothing is never reported as success —
    // and never swallowed either (S9's cancel path logs through the same call).
    store.findPromoById.mockResolvedValueOnce(burned);
    store.releaseSingleUseById.mockResolvedValueOnce(false);

    const res = await patch({ action: "release", id: ID });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/nothing to release/i);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "release_failed",
        summary: "could not release GC-7K2M-9XPQ — it isn't marked as used",
        actor: ACTOR,
      }),
    );
  });

  it("404s (and releases nothing) when the row is gone", async () => {
    store.findPromoById.mockResolvedValueOnce(null);
    const res = await patch({ action: "release", id: ID });
    expect(res.status).toBe(404);
    expect(store.releaseSingleUseById).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });
});

describe("DELETE", () => {
  it("deletes a plain code and logs it", async () => {
    store.deletePromo.mockResolvedValueOnce(promoRow());
    const res = await del({ id: ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(store.deletePromo).toHaveBeenCalledWith(ID);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "deleted",
        summary: "deleted AUGUST2026",
        actor: ACTOR,
      }),
    );
  });

  it("names the order a burned one-time code had paid for", async () => {
    // Deleting a used code is allowed (the UI confirms first) — but the row was
    // the only link between that order's discount and the code that granted it,
    // so the log has to keep it.
    store.deletePromo.mockResolvedValueOnce(
      promoRow({
        code: "GC7K2M9XPQ",
        kind: "single_use",
        redeemedAt: new Date("2026-08-20T18:00:00Z"),
        redeemedByOrderCode: "ABC234",
      }),
    );
    await del({ id: ID });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "deleted",
        summary:
          "deleted GC-7K2M-9XPQ — it had already been used on order ABC234",
      }),
    );
  });

  it("404s an id that no longer exists", async () => {
    store.deletePromo.mockResolvedValueOnce(null);
    const res = await del({ id: ID });
    expect(res.status).toBe(404);
    expect(auditMock).not.toHaveBeenCalled();
  });
});
