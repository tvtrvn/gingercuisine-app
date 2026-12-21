/**
 * E2 (U + real DB): every failure AFTER the single-use claim must hand the code
 * back. Real route + REAL promoStore on the e2e database; only the boundaries
 * that must misbehave are replaced (createOrder, hours, rate limit, origin).
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";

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
    // environment may still carry the URL
  }
  const url = process.env.TEST_DATABASE_URL || envValue(dotEnvLocal, "TEST_DATABASE_URL");
  if (!url) throw new Error("TEST_DATABASE_URL is not set; refusing to run.");
  if (url === envValue(dotEnvLocal, "DATABASE_URL")) {
    throw new Error("TEST_DATABASE_URL equals DATABASE_URL — refusing to run against production.");
  }
  return url;
}
process.env.DATABASE_URL = testDatabaseUrl();

vi.mock("@/lib/requireSameOrigin", () => ({ isSameOrigin: () => true }));
vi.mock("@/lib/rateLimit", () => ({
  getClientIp: () => "203.0.113.9",
  retryAfterSeconds: () => 1,
  orderRateLimit: { limit: vi.fn(async () => ({ success: true, limit: 5, remaining: 4, reset: Date.now() + 60_000 })) },
}));
vi.mock("@/lib/orderingStatus", () => ({ getOrderingAvailability: vi.fn(async () => ({ accepting: true })) }));
vi.mock("@/lib/menuStore", () => ({
  getMenuItems: vi.fn(async () => [{ id: "plate", categoryId: "pho", name: "Plate", description: "", price: 10 }]),
}));
vi.mock("@/lib/orderStore", () => ({ createOrder: vi.fn() }));

const { prisma } = await import("@/lib/prisma");
const { createOrder } = await import("@/lib/orderStore");
const { POST } = await import("./route");
const createOrderMock = vi.mocked(createOrder);

const RUN = `ZZE${randomBytes(3).toString("hex").toUpperCase()}`;
let n = 0;

async function seedSingle(): Promise<string> {
  n += 1;
  const code = `${RUN}${n}`;
  await prisma.promoCode.create({ data: { code, percent: 10, kind: "single_use" } });
  return code;
}
function post(code: string) {
  return POST(
    new NextRequest("http://localhost:3000/api/order", {
      method: "POST",
      body: JSON.stringify({
        items: [{ menuItemId: "plate", quantity: 1 }],
        pickupDetails: { name: "HX", phone: "416 967 1111", pickupTimeOption: "asap" },
        promoCode: code,
        promoPercent: 10,
      }),
    }),
  );
}
function dup() {
  return new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "6.19.2" });
}

beforeAll(async () => {
  await prisma.$connect();
}, 30_000);
afterAll(async () => {
  await prisma.promoCode.deleteMany({ where: { code: { startsWith: RUN } } });
  await prisma.$disconnect();
}, 30_000);
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("E2 real-DB release on every post-claim exit", () => {
  it("createOrder throws a generic error -> 500 and the code is un-burned in MongoDB", async () => {
    const code = await seedSingle();
    createOrderMock.mockRejectedValue(new Error("pool closed"));
    const res = await post(code);
    expect(res.status).toBe(500);
    const row = await prisma.promoCode.findUnique({ where: { code } });
    expect(row?.redeemedAt).toBeNull();
    expect(row?.claimToken).toBeNull();
    expect(row?.timesRedeemed).toBe(1); // gross counter, never decremented: a statistic only
  }, 30_000);

  it("three order-code collisions -> 503 and the code is un-burned", async () => {
    const code = await seedSingle();
    createOrderMock.mockRejectedValue(dup());
    const res = await post(code);
    expect(res.status).toBe(503);
    expect(createOrderMock).toHaveBeenCalledTimes(3);
    const row = await prisma.promoCode.findUnique({ where: { code } });
    expect(row?.redeemedAt).toBeNull();
    expect(row?.claimToken).toBeNull();
  }, 30_000);

  it("collision then success -> burned code stays burned, stamped to the order", async () => {
    const code = await seedSingle();
    createOrderMock
      .mockRejectedValueOnce(dup())
      .mockResolvedValueOnce({
        id: "HXE2OK", createdAt: "", items: [], pickupDetails: { name: "HX", phone: "x", pickupTimeOption: "asap" },
        paymentMethod: "pay_in_person", paymentStatus: "unpaid", orderStatus: "new", source: "website",
        viewToken: "v", totals: { subtotal: 10, discount: 1, tax: 1.17, total: 10.17 },
      } as never);
    const res = await post(code);
    expect(res.status).toBe(201);
    await new Promise((r) => setTimeout(r, 1500)); // fire-and-forget stamp
    const row = await prisma.promoCode.findUnique({ where: { code } });
    expect(row?.redeemedAt).not.toBeNull();
    expect(row?.redeemedByOrderCode).toBe("HXE2OK");
  }, 30_000);

  it("after a failed attempt the SAME code can be used by the next customer", async () => {
    const code = await seedSingle();
    createOrderMock.mockRejectedValueOnce(new Error("boom"));
    expect((await post(code)).status).toBe(500);
    createOrderMock.mockResolvedValueOnce({
      id: "HXE2B", createdAt: "", items: [], pickupDetails: { name: "HX", phone: "x", pickupTimeOption: "asap" },
      paymentMethod: "pay_in_person", paymentStatus: "unpaid", orderStatus: "new", source: "website",
      viewToken: "v", totals: { subtotal: 10, discount: 1, tax: 1.17, total: 10.17 },
    } as never);
    expect((await post(code)).status).toBe(201);
  }, 30_000);
});
