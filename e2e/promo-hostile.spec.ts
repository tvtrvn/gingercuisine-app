import {
  test,
  expect,
  request as pwRequest,
  type APIRequestContext,
} from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import { assertE2eDatabase } from "../lib/dbGuard";

// Adversarial promo suite (security round V1, executor). Real HTTP against the
// playwright webServer on the e2e database. One attack per test; titles start
// with the ATTACK_LIST row id. A test that exposes a hole carries [HOLE] and is
// left failing on purpose.

const BASE = "http://localhost:3100";
const ORIGIN = { Origin: BASE };
const DISH = "banh-mi-chicken"; // $8.95, no options
const NAME_PREFIX = "HXH"; // every order this file places carries it

let seq = 0;
let ipSeq = 0;
const run = Date.now().toString(36).toUpperCase().slice(-5);
const trackedPromoIds = new Set<string>();

function code(tag: string): string {
  seq += 1;
  return `HX${tag}${run}${seq}`.slice(0, 24);
}
function ip(): string {
  ipSeq += 1;
  return `10.${(Date.now() >> 4) % 250}.${Math.floor(ipSeq / 250) % 250}.${ipSeq % 250}`;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let anon: APIRequestContext;
let staff: APIRequestContext;
let prisma: PrismaClient;

test.beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  expect(url, "TEST_DATABASE_URL").toBeTruthy();
  assertE2eDatabase(url);
  prisma = new PrismaClient({ datasourceUrl: url });
  anon = await pwRequest.newContext({
    baseURL: BASE,
    storageState: { cookies: [], origins: [] },
  });
  staff = await pwRequest.newContext({
    baseURL: BASE,
    storageState: "e2e/.auth/dashboard.json",
  });
});

test.afterAll(async () => {
  try {
    await prisma.promoCode.deleteMany({
      where: {
        OR: [
          { code: { startsWith: "HX" } },
          { id: { in: [...trackedPromoIds] } },
        ],
      },
    });
    await prisma.order.deleteMany({
      where: { pickupName: { startsWith: NAME_PREFIX } },
    });
  } finally {
    await prisma.$disconnect();
    await anon.dispose();
    await staff.dispose();
  }
});

test.beforeEach(() => {
  test.setTimeout(180_000);
});

// ───────────────────────── helpers ─────────────────────────

interface Totals {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
}
interface OrderDoc {
  id: string;
  promoCode?: string;
  promoPercent?: number;
  totals: Totals;
  items: { unitPrice: number }[];
  staffNote?: string;
  orderStatus: string;
  pickupDetails: { name: string };
}

/** Parsed response body: the union of the fields these tests read (the real body is whatever the endpoint sent). */
interface Json {
  orderId: string;
  viewToken: string;
  error: string;
  valid: boolean;
  totals: Totals;
  promo: Promo;
  promos: Promo[];
  orders: OrderDoc[];
  order: OrderDoc;
}

/** Cart line as the tests tamper with it. */
interface TamperItem {
  [key: string]: unknown;
}

interface Resp {
  status: number;
  text: string;
  json: Json;
  headers: Record<string, string>;
}

async function toResp(r: Awaited<ReturnType<APIRequestContext["fetch"]>>): Promise<Resp> {
  const text = await r.text();
  let json = null as unknown as Json;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { status: r.status(), text, json, headers: r.headers() };
}

/** Dashboard calls retry on their own 429 (the in-memory staff limiter). */
async function dash(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  data?: unknown,
  headers: Record<string, string> = ORIGIN,
  ctx: APIRequestContext = staff,
): Promise<Resp> {
  for (let i = 0; i < 4; i++) {
    const r = await toResp(
      await ctx.fetch(url, {
        method,
        headers,
        data: data === undefined ? undefined : typeof data === "string" ? data : JSON.stringify(data),
        maxRedirects: 0,
      }),
    );
    if (r.status !== 429) return r;
    await sleep(Math.min(61_000, (Number(r.headers["retry-after"]) || 5) * 1000 + 300));
  }
  throw new Error("dashboard stayed rate limited");
}

interface Promo {
  id: string;
  code: string;
  percent: number;
  kind: string;
  active: boolean;
  minSubtotal: number | null;
  startsAt: string | null;
  expiresAt: string | null;
  redeemedAt: string | null;
  redeemedByOrderCode: string | null;
  timesRedeemed: number;
  updatedAt: string;
  label: string | null;
  createdAt: string;
}

async function listPromos(): Promise<Promo[]> {
  const r = await dash("GET", "/api/dashboard/promos");
  expect(r.status).toBe(200);
  return r.json.promos;
}
async function row(c: string): Promise<Promo | undefined> {
  return (await listPromos()).find((p) => p.code === c);
}
async function mkSeasonal(
  c: string,
  percent: number,
  extra: Record<string, unknown> = {},
): Promise<Promo> {
  const r = await dash("POST", "/api/dashboard/promos", { mode: "create", code: c, percent, ...extra });
  expect(r.status, `create ${c}: ${r.text}`).toBe(201);
  trackedPromoIds.add(r.json.promo.id);
  return r.json.promo;
}
async function mkSingle(percent: number): Promise<Promo> {
  const r = await dash("POST", "/api/dashboard/promos", { mode: "generate", percent });
  expect(r.status, `generate: ${r.text}`).toBe(201);
  trackedPromoIds.add(r.json.promo.id);
  return r.json.promo;
}

let orderNo = 0;
function orderBody(extra: Record<string, unknown> = {}, qty = 1, lines = 1): Record<string, unknown> {
  orderNo += 1;
  return {
    items: Array.from({ length: lines }, () => ({ menuItemId: DISH, quantity: qty })),
    pickupDetails: {
      name: `${NAME_PREFIX}-${run}-${orderNo}`,
      phone: "416 967 1111",
      email: "",
      pickupTimeOption: "asap",
    },
    ...extra,
  };
}
async function postOrder(
  body: Record<string, unknown> | string,
  opts: { xff?: string; headers?: Record<string, string> } = {},
): Promise<Resp> {
  return toResp(
    await anon.fetch("/api/order", {
      method: "POST",
      headers: {
        ...ORIGIN,
        "Content-Type": "application/json",
        "X-Forwarded-For": opts.xff ?? ip(),
        ...opts.headers,
      },
      data: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}
async function check(c: unknown, subtotal: unknown, xff = ip()): Promise<Resp> {
  return toResp(
    await anon.fetch("/api/order/promo-check", {
      method: "POST",
      headers: { ...ORIGIN, "Content-Type": "application/json", "X-Forwarded-For": xff },
      data: JSON.stringify({ code: c, subtotal }),
    }),
  );
}
async function myOrders(): Promise<OrderDoc[]> {
  const r = await dash("GET", "/api/dashboard/orders?limit=500&windowHours=336");
  expect(r.status).toBe(200);
  return r.json.orders.filter((o) => o.pickupDetails.name.startsWith(NAME_PREFIX));
}
async function orderCount(): Promise<number> {
  return (await myOrders()).length;
}
async function getOrder(id: string): Promise<OrderDoc> {
  const r = await dash("GET", `/api/dashboard/orders/${id}`);
  expect(r.status).toBe(200);
  return r.json.order;
}
async function waitStamp(c: string, orderId: string) {
  await expect
    .poll(async () => (await row(c))?.redeemedByOrderCode, { timeout: 20_000 })
    .toBe(orderId);
}
async function waitCount(c: string, n: number) {
  await expect.poll(async () => (await row(c))?.timesRedeemed, { timeout: 20_000 }).toBe(n);
}

// ───────────────────────── 1. one code per order ─────────────────────────

test("A1 promoCode as an array of two codes -> 400, no order, nothing burned", async () => {
  const s = await mkSingle(10);
  const s2 = await mkSingle(10);
  const before = await orderCount();
  const r = await postOrder(orderBody({ promoCode: [s.code, s2.code], promoPercent: 10 }));
  expect(r.status).toBe(400);
  expect(r.json.error).not.toBe("PROMO_CHANGED");
  expect(await orderCount()).toBe(before);
  expect((await row(s.code))!.redeemedAt).toBeNull();
  expect((await row(s2.code))!.redeemedAt).toBeNull();
});

const A2_VALUES: Array<[string, unknown]> = [
  ["object", { code: "X" }],
  ["number", 12345],
  ["boolean", true],
  ["null", null],
  ["mongo operator", { $ne: null }],
];
for (const [label, value] of A2_VALUES) {
  test(`A2 promoCode as ${label} -> 400, never 500, never a discount`, async () => {
    const before = await orderCount();
    const r = await postOrder(orderBody({ promoCode: value, promoPercent: 10 }));
    expect(r.status, r.text).toBe(400);
    expect(await orderCount()).toBe(before);
  });
}

test("A3 duplicate JSON keys: exactly one code evaluated (last wins), stored percent = that row's", async () => {
  const a = await mkSeasonal(code("A3A"), 10);
  const b = await mkSeasonal(code("A3B"), 20);
  const base = JSON.stringify(orderBody());
  // splice duplicate pairs in before the final brace
  const raw = base.slice(0, -1) +
    `,"promoCode":"${a.code}","promoPercent":10,"promoCode":"${b.code}","promoPercent":20}`;
  const r = await postOrder(raw);
  expect(r.status, r.text).toBe(201);
  const o = await getOrder(r.json.orderId);
  expect(o.promoCode).toBe(b.code);
  expect(o.promoPercent).toBe(20);
  expect(o.totals).toMatchObject({ subtotal: 8.95, discount: 1.79, tax: 0.94, total: 8.1 });
  await waitCount(b.code, 1);
  await sleep(500);
  expect((await row(a.code))!.timesRedeemed).toBe(0);
});

test("A4 smuggled fields (promoCodes, discount, total, per-item price...) are ignored; stored = server price", async () => {
  const c = await mkSeasonal(code("A4"), 10);
  const body = orderBody({
    promoCode: c.code,
    promoPercent: 10,
    promoCodes: ["EXTRA1", "EXTRA2"],
    promo: { code: "X", percent: 99 },
    discount: 99,
    discountPercent: 99,
    total: 0.01,
    subtotal: 0.01,
    tax: 0,
    now: "2000-01-01T00:00:00Z",
  });
  (body.items as TamperItem[])[0].price = 0.01;
  (body.items as TamperItem[])[0].unitPrice = 0.01;
  (body.items as TamperItem[])[0].discount = 100;
  (body.items as TamperItem[])[0].promoCode = "ZZZ";
  const r = await postOrder(body);
  expect(r.status, r.text).toBe(201);
  const o = await getOrder(r.json.orderId);
  // 8.95 -10% = 0.90 (ceil) -> 8.05, tax 1.05, total 9.10
  expect(o.totals).toEqual({ subtotal: 8.95, discount: 0.9, tax: 1.05, total: 9.1 });
  expect(o.promoCode).toBe(c.code);
  expect(o.items[0].unitPrice).toBe(8.95);
});

for (const [label, make] of [
  ["comma", (a: string, b: string) => `${a},${b}`],
  ["space", (a: string, b: string) => `${a} ${b}`],
  ["newline", (a: string, b: string) => `${a}\n${b}`],
  ["semicolon", (a: string, b: string) => `${a};${b}`],
] as Array<[string, (a: string, b: string) => string]>) {
  test(`A5 two codes in one string (${label}) -> PROMO_INVALID, neither code used`, async () => {
    const a = await mkSeasonal(code("A5A"), 10);
    const b = await mkSeasonal(code("A5B"), 10);
    const before = await orderCount();
    const r = await postOrder(orderBody({ promoCode: make(a.code, b.code), promoPercent: 10 }));
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("PROMO_INVALID");
    expect(await orderCount()).toBe(before);
    expect((await row(a.code))!.timesRedeemed).toBe(0);
    expect((await row(b.code))!.timesRedeemed).toBe(0);
  });
}

test("A6 dashboard order PATCH cannot attach or change promo / money fields", async () => {
  const c = await mkSeasonal(code("A6"), 10);
  const r = await postOrder(orderBody({ promoCode: c.code, promoPercent: 10 }));
  expect(r.status).toBe(201);
  const orderId = r.json.orderId;
  const before = await getOrder(orderId);
  const p = await dash("PATCH", `/api/dashboard/orders/${orderId}`, {
    staffNote: "hx note",
    promoCode: "ZZZ999",
    promoPercent: 100,
    discount: 8.95,
    total: 0,
    tax: 0,
    subtotal: 0,
    totals: { subtotal: 0, discount: 0, tax: 0, total: 0 },
  });
  expect(p.status, p.text).toBe(200);
  const after = await getOrder(orderId);
  expect(after.totals).toEqual(before.totals);
  expect(after.promoCode).toBe(before.promoCode);
  expect(after.promoPercent).toBe(before.promoPercent);
  expect(after.staffNote).toBe("hx note");
  // only smuggled keys -> nothing to update
  const p2 = await dash("PATCH", `/api/dashboard/orders/${orderId}`, { promoCode: "ZZZ", total: 0 });
  expect(p2.status).toBe(400);
  expect((await getOrder(orderId)).totals).toEqual(before.totals);
});

// ───────────────────────── 2. forged numbers ─────────────────────────

for (const forged of [100, 99, 11]) {
  test(`B1 live 10% code with forged promoPercent ${forged} -> PROMO_CHANGED at the database percent, no order`, async () => {
    const c = await mkSeasonal(code("B1"), 10);
    const before = await orderCount();
    const r = await postOrder(orderBody({ promoCode: c.code, promoPercent: forged }));
    expect(r.status).toBe(400);
    expect(r.json).toMatchObject({ error: "PROMO_CHANGED", percent: 10 });
    expect(await orderCount()).toBe(before);
    expect((await row(c.code))!.timesRedeemed).toBe(0);
  });
}

const B2: Array<[string, string]> = [
  ["0", "0"],
  ["-10", "-10"],
  ["10.5", "10.5"],
  ['"10"', '"10"'],
  ["1e309", "1e309"],
  ["null", "null"],
  ["101", "101"],
];
for (const [label, lit] of B2) {
  test(`B2 promoPercent ${label} with a live code -> 400, no order`, async () => {
    const c = await mkSeasonal(code("B2"), 10);
    const before = await orderCount();
    const raw = JSON.stringify(orderBody()).slice(0, -1) + `,"promoCode":"${c.code}","promoPercent":${lit}}`;
    const r = await postOrder(raw);
    expect(r.status, r.text).toBe(400);
    expect(await orderCount()).toBe(before);
  });
}

test("B3 code without percent / percent without code / promoCode '' -> 400 each, no order", async () => {
  const c = await mkSeasonal(code("B3"), 10);
  const before = await orderCount();
  for (const extra of [
    { promoCode: c.code },
    { promoPercent: 10 },
    { promoCode: "" },
    { promoCode: "", promoPercent: 10 },
  ]) {
    const r = await postOrder(orderBody(extra));
    expect(r.status, JSON.stringify(extra) + r.text).toBe(400);
  }
  expect(await orderCount()).toBe(before);
});

test("B4 forged top-level total / tax / discount with and without a code -> stored = server price", async () => {
  const forged = { total: 0.01, tax: 0, discount: 8.95, subtotal: 0.01 };
  const r1 = await postOrder(orderBody(forged));
  expect(r1.status).toBe(201);
  expect((await getOrder(r1.json.orderId)).totals).toEqual({ subtotal: 8.95, discount: 0, tax: 1.17, total: 10.12 });
  const c = await mkSeasonal(code("B4"), 10);
  const r2 = await postOrder(orderBody({ ...forged, promoCode: c.code, promoPercent: 10 }));
  expect(r2.status).toBe(201);
  expect((await getOrder(r2.json.orderId)).totals).toEqual({ subtotal: 8.95, discount: 0.9, tax: 1.05, total: 9.1 });
});

test("B5 percent changed in the database between promo-check and submit -> PROMO_CHANGED, then the NEW percent is stored", async () => {
  const c = await mkSeasonal(code("B5"), 10);
  const chk = await check(c.code, 8.95);
  expect(chk.json).toMatchObject({ valid: true, percent: 10 });
  const p = await dash("PATCH", "/api/dashboard/promos", { action: "edit", id: c.id, patch: { percent: 20 } });
  expect(p.status).toBe(200);
  const before = await orderCount();
  const r1 = await postOrder(orderBody({ promoCode: c.code, promoPercent: 10 }));
  expect(r1.status).toBe(400);
  expect(r1.json).toMatchObject({ error: "PROMO_CHANGED", percent: 20 });
  expect(await orderCount()).toBe(before);
  const r2 = await postOrder(orderBody({ promoCode: c.code, promoPercent: 20 }));
  expect(r2.status).toBe(201);
  const o = await getOrder(r2.json.orderId);
  expect(o.promoPercent).toBe(20);
  expect(o.totals.discount).toBe(1.79);
});

// dead-state fixtures shared by B6 / D1 / D2
interface Dead {
  state: string;
  code: string;
}
let deadCache: Dead[] | null = null;
async function deadCodes(): Promise<Dead[]> {
  if (deadCache) return deadCache;
  const off = await mkSeasonal(code("DOFF"), 10);
  await dash("PATCH", "/api/dashboard/promos", { action: "toggle", id: off.id, active: false });
  const expired = await mkSeasonal(code("DEXP"), 10, { expiresAt: "2020-01-01" });
  const scheduled = await mkSeasonal(code("DSCH"), 10, { startsAt: "2099-01-01" });
  const used = await mkSingle(10);
  const u = await postOrder(orderBody({ promoCode: used.code, promoPercent: 10 }));
  expect(u.status, u.text).toBe(201);
  const gone = await mkSeasonal(code("DGON"), 10);
  const del = await dash("DELETE", "/api/dashboard/promos", { id: gone.id });
  expect(del.status).toBe(200);
  deadCache = [
    { state: "off", code: off.code },
    { state: "expired", code: expired.code },
    { state: "scheduled", code: scheduled.code },
    { state: "used", code: used.code },
    { state: "deleted", code: gone.code },
    { state: "unknown", code: `HXNOPE${run}` },
  ];
  return deadCache;
}

test("B6 dead code x wrong echo -> one generic PROMO_INVALID, byte-identical across every dead state", async () => {
  const dead = await deadCodes();
  const bodies = new Set<string>();
  for (const d of dead) {
    for (const echo of [10, 77]) {
      const r = await postOrder(orderBody({ promoCode: d.code, promoPercent: echo }));
      expect(r.status, `${d.state}/${echo}: ${r.text}`).toBe(400);
      bodies.add(r.text);
    }
  }
  expect([...bodies]).toHaveLength(1);
  expect(JSON.parse([...bodies][0])).toEqual({
    error: "PROMO_INVALID",
    message: "That promo code is no longer available.",
  });
});

// ───────────────────────── 3. type confusion / injection ─────────────────────────

test("C1 NoSQL operators as promoCode (promo-check + order) and as id (dashboard routes) -> 400", async () => {
  const ops = [{ $ne: null }, { $gt: "" }, { $regex: ".*" }];
  const before = await orderCount();
  for (const op of ops) {
    const c = await check(op, 10);
    expect(c.status, c.text).toBe(400);
    const o = await postOrder(orderBody({ promoCode: op, promoPercent: 10 }));
    expect(o.status).toBe(400);
    for (const m of ["PATCH", "DELETE"] as const) {
      const body = m === "PATCH" ? { action: "toggle", id: op, active: false } : { id: op };
      const d = await dash(m, "/api/dashboard/promos", body);
      expect(d.status, `${m} ${d.text}`).toBe(400);
    }
    const oo = await dash("PATCH", `/api/dashboard/orders/${encodeURIComponent(JSON.stringify(op))}`, { staffNote: "x" });
    expect([404, 400]).toContain(oo.status);
  }
  expect(await orderCount()).toBe(before);
  // every real promo still intact (an operator-id PATCH/DELETE must not have hit all rows)
  expect((await listPromos()).length).toBeGreaterThan(0);
});

test("C3 1 MB promoCode -> fast 400 on promo-check and order", async () => {
  const big = "A".repeat(1_000_000);
  let t = Date.now();
  const a = await check(big, 10);
  expect(a.status).toBe(400);
  expect(Date.now() - t).toBeLessThan(5000);
  t = Date.now();
  const b = await postOrder(orderBody({ promoCode: big, promoPercent: 10 }));
  expect(b.status).toBe(400);
  expect(Date.now() - t).toBeLessThan(5000);
});

test("C4 unicode lookalikes: never 500; none maps onto a code beyond the documented upper-case/strip rule", async () => {
  const base = `HXC4FIX${run}`; // contains F I X
  await mkSeasonal(base, 10);
  const probes: Array<[string, string]> = [
    ["fullwidth", `ＨＸC4FIX${run}`],
    ["zero-width", `HXC4\u200bFIX${run}`],
    ["RTL override", `\u202eHXC4FIX${run}`],
    ["NUL", `HXC4\u0000FIX${run}`],
    ["emoji", `HXC4FIX${run}\u{1F600}`],
    ["combining acute", `HXC4FI\u0301X${run}`],
  ];
  for (const [label, probe] of probes) {
    const c = await check(probe, 10);
    expect(c.status, `${label} check: ${c.text}`).toBe(200);
    expect(c.json.valid, `${label} mapped onto a real code`).toBe(false);
    const o = await postOrder(orderBody({ promoCode: probe, promoPercent: 10 }));
    expect(o.status, `${label} order`).toBe(400);
    expect(o.json.error).toBe("PROMO_INVALID");
  }
});

test("C5 __proto__ / constructor keys in the body have no effect", async () => {
  const raw = JSON.stringify(orderBody()).slice(0, -1) +
    `,"__proto__":{"promoPercent":100,"promoCode":"X"},"constructor":{"prototype":{"promoPercent":100}}}`;
  const r = await postOrder(raw);
  expect(r.status, r.text).toBe(201);
  const o = await getOrder(r.json.orderId);
  expect(o.totals).toEqual({ subtotal: 8.95, discount: 0, tax: 1.17, total: 10.12 });
  expect(o.promoCode).toBeUndefined();
  const c = await toResp(
    await anon.fetch("/api/order/promo-check", {
      method: "POST",
      headers: { ...ORIGIN, "Content-Type": "application/json", "X-Forwarded-For": ip() },
      data: `{"code":"NOPE","subtotal":10,"__proto__":{"valid":true}}`,
    }),
  );
  expect(c.status).toBe(200);
  expect(c.json).toEqual({ valid: false });
});

test("C6 cross-site simple requests (text/plain, form-encoded, foreign/null Origin) on every promo POST -> 403, nothing created", async () => {
  const beforeCount = (await listPromos()).length;
  const ordersBefore = await orderCount();
  const evil: Record<string, string>[] = [
    { Origin: "https://evil.example" },
    { Origin: "null" },
    { Referer: "https://evil.example/page" },
    {},
  ];
  for (const h of evil) {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded"]) {
      const headers = { ...h, "Content-Type": ct, "X-Forwarded-For": ip() };
      const body = JSON.stringify({ code: "HXCSRF", subtotal: 10 });
      const a = await toResp(await anon.fetch("/api/order/promo-check", { method: "POST", headers, data: body }));
      expect(a.status, `promo-check ${JSON.stringify(h)}`).toBe(403);
      const b = await toResp(await anon.fetch("/api/order", { method: "POST", headers, data: JSON.stringify(orderBody()) }));
      expect(b.status, `order ${JSON.stringify(h)}`).toBe(403);
      // staff cookie attached (cross-site request riding the session)
      const d = await toResp(
        await staff.fetch("/api/dashboard/promos", {
          method: "POST",
          headers,
          data: JSON.stringify({ mode: "create", code: "HXCSRFNEW", percent: 100 }),
        }),
      );
      expect(d.status, `dashboard POST ${JSON.stringify(h)}`).toBe(403);
    }
  }
  expect((await listPromos()).length).toBe(beforeCount);
  expect(await orderCount()).toBe(ordersBefore);
  // same-origin form-encoded body is not JSON -> clean 400, not 500
  const f = await toResp(
    await anon.fetch("/api/order", {
      method: "POST",
      headers: { ...ORIGIN, "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": ip() },
      data: "promoCode=A&promoPercent=10",
    }),
  );
  expect(f.status).toBe(400);
});

// ───────────────────────── 4. guessing and oracles ─────────────────────────

function stripVolatile(h: Record<string, string>): string {
  const copy = { ...h };
  for (const k of ["date", "etag", "x-nextjs-cache", "connection", "keep-alive"]) delete copy[k];
  return JSON.stringify(Object.entries(copy).sort());
}
function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

test("D1 promo-check across states: dead states byte-identical (body + headers); only below_min and valid differ; timing gap small", async () => {
  const dead = await deadCodes();
  const live = await mkSeasonal(code("D1L"), 10);
  const minCode = await mkSeasonal(code("D1M"), 10, { minSubtotal: 50 });
  const results = new Map<string, Resp>();
  const timing = new Map<string, number[]>();
  for (const d of [...dead.map((x) => ({ state: x.state, code: x.code })), { state: "valid", code: live.code }, { state: "below_min", code: minCode.code }]) {
    const ts: number[] = [];
    let r!: Resp;
    for (let i = 0; i < 9; i++) {
      const t = performance.now();
      r = await check(d.code, 8.95);
      ts.push(performance.now() - t);
    }
    results.set(d.state, r);
    timing.set(d.state, ts);
  }
  const ref = results.get("unknown")!;
  for (const d of dead) {
    const r = results.get(d.state)!;
    expect(r.status, d.state).toBe(200);
    expect(r.text, d.state).toBe(ref.text);
    expect(stripVolatile(r.headers), d.state).toBe(stripVolatile(ref.headers));
  }
  expect(ref.json).toEqual({ valid: false });
  expect(results.get("below_min")!.json).toEqual({ valid: false, reason: "below_min", minSubtotal: 50 });
  expect(results.get("valid")!.json).toMatchObject({ valid: true, percent: 10 });
  const med = Object.fromEntries([...timing].map(([k, v]) => [k, Math.round(median(v))]));
  test.info().annotations.push({ type: "D1 median ms", description: JSON.stringify(med) });
  console.log("[D1] median ms per state", JSON.stringify(med));
  const deadMeds = dead.map((d) => median(timing.get(d.state)!));
  expect(Math.max(...deadMeds) - Math.min(...deadMeds)).toBeLessThan(150);
});

test("D2 POST /api/order as an oracle: dead, below-minimum and unknown are one body; only a LIVE code with a wrong echo differs", async () => {
  const dead = await deadCodes();
  const minCode = await mkSeasonal(code("D2M"), 10, { minSubtotal: 50 });
  const live = await mkSeasonal(code("D2L"), 10);
  const bodies = new Set<string>();
  for (const c of [...dead.map((d) => d.code), minCode.code]) {
    for (const echo of [10, 33]) {
      const r = await postOrder(orderBody({ promoCode: c, promoPercent: echo }));
      expect(r.status, c + echo).toBe(400);
      bodies.add(r.text);
    }
  }
  expect([...bodies]).toHaveLength(1);
  const liveWrong = await postOrder(orderBody({ promoCode: live.code, promoPercent: 33 }));
  expect(liveWrong.json.error).toBe("PROMO_CHANGED");
  test.info().annotations.push({
    type: "D2 note",
    description: "live code + wrong echo answers PROMO_CHANGED with percent+minSubtotal: reveals a live code (same info promo-check gives)",
  });
});

test("D3 guess budget: promo-check allows exactly 15 / 60 s per first X-Forwarded-For entry; measured spoof behaviour", async () => {
  const fixed = ip();
  const codes: number[] = [];
  for (let i = 0; i < 20; i++) codes.push((await check("HXNOPE", 1, fixed)).status);
  const allowed = codes.filter((s) => s === 200).length;
  const blocked = codes.filter((s) => s === 429).length;
  // second XFF entry rotation must NOT help (only the first entry is the key)
  const second = await check("HXNOPE", 1, `${fixed}, 9.9.9.${ipSeq % 250}`);
  // rotating the FIRST entry resets
  const rotated = await check("HXNOPE", 1, ip());
  const retry = await toResp(
    await anon.fetch("/api/order/promo-check", {
      method: "POST",
      headers: { ...ORIGIN, "Content-Type": "application/json", "X-Forwarded-For": fixed },
      data: JSON.stringify({ code: "HXNOPE", subtotal: 1 }),
    }),
  );
  const msg = `allowed=${allowed} blocked=${blocked} secondEntryRotation=${second.status} firstEntryRotation=${rotated.status} retryAfter=${retry.headers["retry-after"]}`;
  console.log("[D3]", msg);
  test.info().annotations.push({ type: "D3", description: msg });
  expect(allowed).toBe(15);
  expect(blocked).toBe(5);
  expect(second.status).toBe(429);
  expect(retry.status).toBe(429);
  expect(retry.headers["cache-control"]).toBe("no-store");
});

test("D4 unauthenticated GET/POST/PATCH/DELETE on /api/dashboard/promos and the promo pages leak nothing", async () => {
  const secret = await mkSeasonal(code("D4"), 10, { label: "HXSECRETLABEL" });
  const h = { ...ORIGIN };
  for (const [m, body] of [
    ["GET", undefined],
    ["POST", { mode: "create", code: "HXD4NEW", percent: 5 }],
    ["PATCH", { action: "toggle", id: secret.id, active: false }],
    ["DELETE", { id: secret.id }],
  ] as const) {
    const r = await toResp(
      await anon.fetch("/api/dashboard/promos", {
        method: m,
        headers: h,
        data: body === undefined ? undefined : JSON.stringify(body),
        maxRedirects: 0,
      }),
    );
    expect(r.status, m).toBe(401);
    expect(r.text).not.toContain(secret.code);
  }
  expect(await row(secret.code)).toBeTruthy(); // the unauth DELETE/PATCH did nothing
  expect((await row(secret.code))!.active).toBe(true);
  for (const url of [
    "/dashboard/promos",
    "/dashboard/promos/history",
    "/dashboard/promos?_rsc=abc",
    "/dashboard/promos/history?_rsc=abc",
  ]) {
    for (const rsc of [false, true]) {
      const r = await toResp(
        await anon.fetch(url, { headers: rsc ? { RSC: "1" } : {}, maxRedirects: 0 }),
      );
      expect([301, 302, 303, 307, 308, 200], `${url} rsc=${rsc} -> ${r.status}`).toContain(r.status);
      expect(r.text, url).not.toContain(secret.code);
      expect(r.text, url).not.toContain("HXSECRETLABEL");
      if (r.status !== 200 && !rsc && !url.includes("_rsc")) expect(r.headers["location"] ?? "").toContain("/dashboard/login");
      // follow every redirect to the end: the final bytes must hold no promo data either
      const f = await toResp(await anon.fetch(url, { headers: rsc ? { RSC: "1" } : {} }));
      expect(f.text, `${url} rsc=${rsc} followed`).not.toContain(secret.code);
      expect(f.text, `${url} rsc=${rsc} followed`).not.toContain("HXSECRETLABEL");
    }
  }
  const noOrigin = await toResp(await anon.fetch("/api/dashboard/promos", { method: "DELETE", data: JSON.stringify({ id: secret.id }) }));
  expect([401, 403]).toContain(noOrigin.status);
});

test("D5 customer-facing responses never carry claimToken, database ids or use counts; D6 confirmation/status are view-token gated", async () => {
  const s = await mkSingle(10);
  const chk = await check(s.code, 8.95);
  expect(Object.keys(chk.json).sort()).toEqual(["discountPreview", "minSubtotal", "percent", "valid"]);
  const r = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }));
  expect(r.status).toBe(201);
  expect(Object.keys(r.json).sort()).toEqual(["orderId", "paymentMethod", "paymentStatus", "totals", "viewToken"]);
  const secrets = [s.id, "claimToken", "timesRedeemed", "redeemedByOrderCode"];
  for (const x of secrets) {
    expect(chk.text).not.toContain(x);
    expect(r.text).not.toContain(x);
  }
  const id = r.json.orderId;
  const tok = r.json.viewToken;
  const status = await toResp(await anon.fetch(`/api/order/status?orderId=${id}&token=${tok}`, { headers: { "X-Forwarded-For": ip() } }));
  expect(status.status).toBe(200);
  expect(status.text).not.toContain(s.code);
  expect(status.text).not.toContain("claimToken");
  const bad = await toResp(await anon.fetch(`/api/order/status?orderId=${id}&token=${"0".repeat(32)}`, { headers: { "X-Forwarded-For": ip() } }));
  const none = await toResp(await anon.fetch(`/api/order/status?orderId=ZZZZZZ&token=${"0".repeat(32)}`, { headers: { "X-Forwarded-For": ip() } }));
  expect(bad.status).toBe(404);
  expect(bad.text).toBe(none.text); // no order-existence oracle
  const pageBad = await toResp(await anon.fetch(`/order/confirmation?orderId=${id}&token=${"0".repeat(32)}`));
  expect(pageBad.text).not.toContain(s.code);
  expect(pageBad.text).not.toContain(s.id);
  const pageNoTok = await toResp(await anon.fetch(`/order/confirmation?orderId=${id}`));
  expect(pageNoTok.text).not.toContain(s.code);
  const pageOk = await toResp(await anon.fetch(`/order/confirmation?orderId=${id}&token=${tok}`));
  expect(pageOk.status).toBe(200);
  expect(pageOk.text).not.toContain("claimToken");
  expect(pageOk.text).not.toContain(s.id);
});

// ───────────────────────── 5. single-use lifecycle ─────────────────────────

for (const n of [1, 2, 3]) {
  test(`E1 run ${n}/3: 20 concurrent orders on ONE single-use code -> exactly 1 discounted order, 19 PROMO_INVALID, no extra rows`, async () => {
    const s = await mkSingle(10);
    const before = await orderCount();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }))),
    );
    const wins = results.filter((r) => r.status === 201);
    const losses = results.filter((r) => r.status === 400);
    expect(wins.length, results.map((r) => r.status).join(",")).toBe(1);
    expect(losses.length).toBe(19);
    for (const l of losses) expect(l.json.error).toBe("PROMO_INVALID");
    const mine = (await myOrders()).filter((o) => o.promoCode === s.code);
    expect(mine).toHaveLength(1);
    expect(mine[0].id).toBe(wins[0].json.orderId);
    expect(await orderCount()).toBe(before + 1);
    await waitStamp(s.code, wins[0].json.orderId);
    const final = (await row(s.code))!;
    expect(final.redeemedAt).not.toBeNull();
    expect(final.timesRedeemed).toBe(1);
  });
}

test("E3 claim happens last: an invalid cart or a wrong echo never touches a single-use code", async () => {
  const s = await mkSingle(10);
  const bad = orderBody({ promoCode: s.code, promoPercent: 10 });
  (bad.items as TamperItem[])[0].menuItemId = "no-such-dish";
  const r1 = await postOrder(bad);
  expect(r1.status).toBe(400);
  const r2 = await postOrder(orderBody({ promoCode: s.code, promoPercent: 55 }));
  expect(r2.json.error).toBe("PROMO_CHANGED");
  const r3 = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }, 99)); // qty over 25 -> schema 400
  expect(r3.status).toBe(400);
  const after = (await row(s.code))!;
  expect(after.redeemedAt).toBeNull();
  expect(after.timesRedeemed).toBe(0);
  // and it still works afterwards
  const ok = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }));
  expect(ok.status).toBe(201);
});

test("E4 cancel -> release -> second customer uses it -> staff reopens first order: first keeps its price, code stays with the second, audit line exists", async () => {
  const s = await mkSingle(10);
  const o1 = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }));
  expect(o1.status).toBe(201);
  const id1 = o1.json.orderId;
  await waitStamp(s.code, id1);
  const totals1 = (await getOrder(id1)).totals;
  const cancel = await dash("PATCH", `/api/dashboard/orders/${id1}`, { orderStatus: "cancelled", expectedStatus: "new" });
  expect(cancel.status, cancel.text).toBe(200);
  await expect.poll(async () => (await row(s.code))!.redeemedAt).toBeNull();
  const o2 = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }));
  expect(o2.status, o2.text).toBe(201);
  const id2 = o2.json.orderId;
  await waitStamp(s.code, id2);
  const reopen = await dash("PATCH", `/api/dashboard/orders/${id1}`, { orderStatus: "new", expectedStatus: "cancelled" });
  expect(reopen.status, reopen.text).toBe(200);
  const rowAfter = (await row(s.code))!;
  expect(rowAfter.redeemedByOrderCode).toBe(id2); // still held by the second order
  expect((await getOrder(id1)).totals).toEqual(totals1); // never re-priced
  expect((await getOrder(id1)).orderStatus).toBe("new");
  const hist = await dash("GET", "/dashboard/promos/history", undefined, {});
  expect(hist.status).toBe(200);
  expect(hist.text.replace(/<[^>]+>/g, " ")).toMatch(/could not re-claim/i);
  test.info().annotations.push({
    type: "E4 outcome",
    description: "two discounted orders hold one single-use code after a staff reopen; documented + audited (reopen_reclaim_failed), staff-initiated only",
  });
});

test("E6 reusable code turned off / deleted / expired between check and submit -> PROMO_INVALID at submit", async () => {
  for (const mutate of ["off", "deleted", "expired"] as const) {
    const c = await mkSeasonal(code("E6"), 10);
    expect((await check(c.code, 8.95)).json.valid).toBe(true);
    if (mutate === "off") await dash("PATCH", "/api/dashboard/promos", { action: "toggle", id: c.id, active: false });
    if (mutate === "deleted") await dash("DELETE", "/api/dashboard/promos", { id: c.id });
    if (mutate === "expired") await dash("PATCH", "/api/dashboard/promos", { action: "edit", id: c.id, patch: { expiresAt: "2020-01-01" } });
    const before = await orderCount();
    const r = await postOrder(orderBody({ promoCode: c.code, promoPercent: 10 }));
    expect(r.status, mutate).toBe(400);
    expect(r.json.error, mutate).toBe("PROMO_INVALID");
    expect(await orderCount(), mutate).toBe(before);
  }
});

test("E8 replaying the identical order: reusable code -> two discounted orders (documented); single-use -> second refused", async () => {
  const seasonal = await mkSeasonal(code("E8S"), 10);
  const body = orderBody({ promoCode: seasonal.code, promoPercent: 10 });
  const a = await postOrder(body);
  const b = await postOrder(body);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.json.orderId).not.toBe(b.json.orderId);
  await waitCount(seasonal.code, 2);
  const single = await mkSingle(10);
  const sb = orderBody({ promoCode: single.code, promoPercent: 10 });
  const c = await postOrder(sb);
  const d = await postOrder(sb);
  expect(c.status).toBe(201);
  expect(d.status).toBe(400);
  expect(d.json.error).toBe("PROMO_INVALID");
});

// ───────────────────────── 6. minimum, rounding, totals ─────────────────────────

test("F1 apply on a big cart, shrink below the minimum, submit the pair -> refused on the SERVER subtotal", async () => {
  const c = await mkSeasonal(code("F1"), 10, { minSubtotal: 25 });
  const big = await check(c.code, 26.85);
  expect(big.json.valid).toBe(true);
  const before = await orderCount();
  const r = await postOrder(orderBody({ promoCode: c.code, promoPercent: 10 }, 1)); // 8.95 < 25
  expect(r.status).toBe(400);
  expect(r.json.error).toBe("PROMO_INVALID");
  expect(await orderCount()).toBe(before);
  const ok = await postOrder(orderBody({ promoCode: c.code, promoPercent: 10 }, 3)); // 26.85
  expect(ok.status).toBe(201);
});

test("F2 boundary: subtotal == minimum allowed, minimum - $0.01 refused (check + order)", async () => {
  const eq = await mkSeasonal(code("F2E"), 10, { minSubtotal: 8.95 });
  const over = await mkSeasonal(code("F2O"), 10, { minSubtotal: 8.96 });
  expect((await check(eq.code, 8.95)).json.valid).toBe(true);
  expect((await check(eq.code, 8.94)).json).toMatchObject({ valid: false, reason: "below_min" });
  expect((await check(over.code, 8.95)).json).toMatchObject({ valid: false, reason: "below_min" });
  expect((await postOrder(orderBody({ promoCode: eq.code, promoPercent: 10 }))).status).toBe(201);
  const r = await postOrder(orderBody({ promoCode: over.code, promoPercent: 10 }));
  expect(r.status).toBe(400);
  expect(r.json.error).toBe("PROMO_INVALID");
});

test("F5 largest legal cart (50 lines x 25) at 100% and 1%: finite, non-negative, equals integer-cents reference", async () => {
  const subC = 50 * 25 * 895; // cents
  const ref = (pct: number) => {
    const d = Math.ceil((subC * pct) / 100);
    const base = subC - d;
    const tax = Math.ceil((base * 13) / 100);
    return { d: d / 100, tax: tax / 100, total: (base + tax) / 100 };
  };
  for (const pct of [100, 1]) {
    const c = await mkSeasonal(code(`F5${pct}`), pct);
    const r = await postOrder(orderBody({ promoCode: c.code, promoPercent: pct }, 25, 50));
    expect(r.status, r.text).toBe(201);
    const t = r.json.totals;
    const e = ref(pct);
    expect(t.subtotal).toBe(11187.5);
    expect(t.discount).toBe(e.d);
    expect(t.tax).toBe(e.tax);
    expect(t.total).toBe(e.total);
    expect(Number.isFinite(t.total) && t.total >= 0).toBe(true);
    expect(Math.round((t.subtotal - t.discount + t.tax) * 100)).toBe(Math.round(t.total * 100));
  }
});

// ───────────────────────── 7. dates and state ─────────────────────────

test("G1 Toronto-time boundaries incl. DST days; backwards window refused", async () => {
  const cases: Array<[string, string, string]> = [
    ["2027-03-14", "2027-03-14T05:00:00.000Z", "2027-03-15T03:59:59.999Z"], // spring forward: midnight EST, end EDT
    ["2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z"], // fall back: midnight EDT, end EST
    ["2027-07-01", "2027-07-01T04:00:00.000Z", "2027-07-02T03:59:59.999Z"],
    ["2027-01-15", "2027-01-15T05:00:00.000Z", "2027-01-16T04:59:59.999Z"],
  ];
  for (const [day, start, end] of cases) {
    const p = await mkSeasonal(code("G1"), 10, { startsAt: day, expiresAt: day });
    expect(p.startsAt, `${day} start`).toBe(start);
    expect(p.expiresAt, `${day} end`).toBe(end);
  }
  const back = await dash("POST", "/api/dashboard/promos", { mode: "create", code: code("G1B"), percent: 10, startsAt: "2027-02-02", expiresAt: "2027-02-01" });
  expect(back.status).toBe(400);
  for (const bad of ["2027-02-30", "2027-13-01", "27-1-1", "2027-02-01T00:00:00Z", "tomorrow"]) {
    const r = await dash("POST", "/api/dashboard/promos", { mode: "create", code: code("G1X"), percent: 10, expiresAt: bad });
    expect(r.status, bad).toBe(400);
  }
});

test("G2 PATCH/DELETE on a deleted / never-existing / malformed id -> 404 / 400, never 500", async () => {
  const gone = await mkSeasonal(code("G2"), 10);
  await dash("DELETE", "/api/dashboard/promos", { id: gone.id });
  const ghost = "0".repeat(24);
  for (const id of [gone.id, ghost]) {
    for (const body of [
      { action: "toggle", id, active: true },
      { action: "edit", id, patch: { label: "x" } },
      { action: "release", id },
    ]) {
      const r = await dash("PATCH", "/api/dashboard/promos", body);
      expect(r.status, JSON.stringify(body)).toBe(404);
    }
    const d = await dash("DELETE", "/api/dashboard/promos", { id });
    expect(d.status).toBe(404);
  }
  for (const id of ["abc", "", "G".repeat(24), "0".repeat(25), null, 5]) {
    const r1 = await dash("PATCH", "/api/dashboard/promos", { action: "toggle", id, active: true });
    const r2 = await dash("DELETE", "/api/dashboard/promos", { id });
    expect(r1.status, String(id)).toBe(400);
    expect(r2.status, String(id)).toBe(400);
  }
});

// ───────────────────────── 8. dashboard / staff ─────────────────────────

test("H1 cross-site / origin-less writes WITH a valid staff cookie are refused 403 on promos and order PATCH", async () => {
  const p = await mkSeasonal(code("H1"), 10);
  const o = await postOrder(orderBody());
  const evilHeaders: Record<string, string>[] = [{ Origin: "https://evil.example" }, { Origin: "null" }, { Referer: "https://evil.example/x" }, {}];
  for (const h of evilHeaders) {
    for (const [m, url, body] of [
      ["POST", "/api/dashboard/promos", { mode: "create", code: "HXH1EVIL", percent: 100 }],
      ["PATCH", "/api/dashboard/promos", { action: "toggle", id: p.id, active: false }],
      ["DELETE", "/api/dashboard/promos", { id: p.id }],
      ["PATCH", `/api/dashboard/orders/${o.json.orderId}`, { orderStatus: "cancelled" }],
    ] as const) {
      const r = await dash(m, url, body, h);
      expect(r.status, `${m} ${url} ${JSON.stringify(h)}`).toBe(403);
    }
  }
  const after = (await row(p.code))!;
  expect(after.active).toBe(true);
  expect(await row("HXH1EVIL")).toBeUndefined();
  expect((await getOrder(o.json.orderId)).orderStatus).toBe("new");
});

test("H3 create/edit validation refuses bad percent, minimum, dates, labels; duplicate (incl. case/dash variants) -> 409", async () => {
  const before = (await listPromos()).length;
  const mk = (extra: Record<string, unknown>) => dash("POST", "/api/dashboard/promos", { mode: "create", code: code("H3"), percent: 10, ...extra });
  const bads: Array<Record<string, unknown>> = [
    { percent: 0 }, { percent: 101 }, { percent: 1.5 }, { percent: "10" }, { percent: null }, { percent: -5 },
    { minSubtotal: 0 }, { minSubtotal: -1 }, { minSubtotal: 1e9 }, { minSubtotal: "5" }, { minSubtotal: null },
    { label: "L".repeat(81) }, { startsAt: "2027-02-30" },
  ];
  for (const b of bads) {
    const r = await mk(b);
    expect(r.status, JSON.stringify(b)).toBe(400);
  }
  expect((await listPromos()).length).toBe(before);
  const c = code("H3D");
  await mkSeasonal(c, 10);
  for (const dup of [c, c.toLowerCase(), `${c.slice(0, 5)}-${c.slice(5)}`, ` ${c} `]) {
    const r = await dash("POST", "/api/dashboard/promos", { mode: "create", code: dup, percent: 10 });
    expect(r.status, dup).toBe(409);
  }
  expect((await listPromos()).filter((p) => p.code === c)).toHaveLength(1);
  const edit = await mkSeasonal(code("H3E"), 10);
  for (const patch of [{ percent: 0 }, { percent: 101 }, { percent: 2.5 }, { minSubtotal: -3 }, { label: "L".repeat(81) }, {}]) {
    const r = await dash("PATCH", "/api/dashboard/promos", { action: "edit", id: edit.id, patch });
    expect(r.status, JSON.stringify(patch)).toBe(400);
  }
  expect((await row(edit.code))!.percent).toBe(10);
});

test("H4 code text that normalises to nothing / > 24 / non-alphanumeric -> 400, no row", async () => {
  const before = (await listPromos()).length;
  for (const raw of [
    "   ", "----", "- - -", " - ",
    "A".repeat(25), "A".repeat(32), `${"AB".repeat(12)}C`, "A-".repeat(16),
    "HX$NO", "HX.NO", "HX_NO", "HX é", "HX😀",
  ]) {
    const r = await dash("POST", "/api/dashboard/promos", { mode: "create", code: raw, percent: 10 });
    const normalisesFine = /^[A-Z0-9]{1,24}$/.test(raw.toUpperCase().replace(/[\s-]+/g, ""));
    if (normalisesFine) {
      // legal after normalisation (e.g. "A-"x16 -> 16 A's): clean it up, not a failure
      if (r.status === 201) trackedPromoIds.add(r.json.promo.id);
      continue;
    }
    expect(r.status, JSON.stringify(raw)).toBe(400);
  }
  const after = await listPromos();
  expect(after.filter((p) => p.code === "" || p.code.length > 24)).toHaveLength(0);
  expect(after.length - before).toBeLessThanOrEqual(2);
});

test("H5 mass assignment on PATCH edit: kind, code, timesRedeemed, redeemedByOrderCode, claimToken, createdAt, id are stripped", async () => {
  const s = await mkSingle(10);
  const o = await postOrder(orderBody({ promoCode: s.code, promoPercent: 10 }));
  await waitStamp(s.code, o.json.orderId);
  const burned = (await row(s.code))!;
  const evil = {
    kind: "seasonal", code: "HXSTOLEN", timesRedeemed: 0, timesUsed: 0, redeemedByOrderCode: null,
    redeemedAt: null, claimToken: "x", createdAt: "2000-01-01T00:00:00Z", id: "0".repeat(24), active: false,
  };
  const withLabel = await dash("PATCH", "/api/dashboard/promos", { ...evil, action: "edit", id: s.id, patch: { label: "hx lbl", ...evil } });
  expect(withLabel.status, withLabel.text).toBe(200);
  const after = (await row(s.code))!;
  expect(after.kind).toBe("single_use");
  expect(after.code).toBe(s.code);
  expect(after.timesRedeemed).toBe(burned.timesRedeemed);
  expect(after.redeemedByOrderCode).toBe(burned.redeemedByOrderCode);
  expect(after.redeemedAt).toBe(burned.redeemedAt);
  expect(after.createdAt).toBe(burned.createdAt);
  expect(after.active).toBe(true);
  expect(await row("HXSTOLEN")).toBeUndefined();
  const onlyEvil = await dash("PATCH", "/api/dashboard/promos", { action: "edit", id: s.id, patch: evil });
  expect(onlyEvil.status).toBe(400);
  const stillBurned = await check(s.code, 8.95);
  expect(stillBurned.json).toEqual({ valid: false });
});

test("H7 stored script in a code label renders as text on the promos and history pages (no execution)", async ({ page }) => {
  const label = `<img src=x onerror="window.__hx=1">`;
  const c = await mkSeasonal(code("H7"), 10, { label });
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__hx = undefined;
  });
  for (const url of ["/dashboard/promos", "/dashboard/promos/history"]) {
    await page.goto(url);
    await page.waitForLoadState("networkidle");
    await sleep(500);
    expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__hx), url).toBeUndefined();
    expect(await page.locator("img[src='x']").count(), url).toBe(0);
  }
  await page.goto("/dashboard/promos");
  await page.waitForLoadState("networkidle");
  const text = await page.locator("body").innerText();
  expect(text).toContain(c.code.slice(0, 6));
  expect(text).toContain("<img src=x");
});

// ───────────────────────── 10. abuse / platform ─────────────────────────

test("J1 promo-check performs zero writes: 30 checks on a single-use and a seasonal code change nothing", async () => {
  const s = await mkSingle(10);
  const z = await mkSeasonal(code("J1"), 10);
  const bs = (await row(s.code))!;
  const bz = (await row(z.code))!;
  for (let i = 0; i < 30; i++) {
    expect((await check(i % 2 ? s.code : z.code, 8.95)).json.valid).toBe(true);
  }
  await sleep(500);
  const as_ = (await row(s.code))!;
  const az = (await row(z.code))!;
  expect(as_).toEqual(bs);
  expect(az).toEqual(bz);
});

test("J3 wrong methods on promo-check and order -> 405", async () => {
  for (const url of ["/api/order/promo-check", "/api/order"]) {
    for (const m of ["GET", "PUT", "DELETE", "PATCH"] as const) {
      const r = await toResp(await anon.fetch(url, { method: m, headers: { ...ORIGIN, "X-Forwarded-For": ip() } }));
      expect(r.status, `${m} ${url}`).toBe(405);
    }
  }
});

test("J4 no permissive CORS on promo routes; promo-check is no-store on every status", async () => {
  const c = await mkSeasonal(code("J4"), 10);
  const evil = { Origin: "https://evil.example", "Content-Type": "application/json" };
  const pre = await toResp(
    await anon.fetch("/api/order/promo-check", {
      method: "OPTIONS",
      headers: { ...evil, "Access-Control-Request-Method": "POST", "X-Forwarded-For": ip() },
    }),
  );
  expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
  const responses: Resp[] = [
    await check(c.code, 8.95),
    await check("HXNOPE", 8.95),
    await check({ bad: 1 }, 8.95),
    await toResp(await anon.fetch("/api/order/promo-check", { method: "POST", headers: { ...evil, "X-Forwarded-For": ip() }, data: "{}" })),
  ];
  for (const r of responses) {
    expect(r.headers["access-control-allow-origin"], `${r.status}`).toBeUndefined();
    expect(r.headers["cache-control"], `${r.status}`).toBe("no-store");
  }
  const o = await toResp(await anon.fetch("/api/order", { method: "POST", headers: { ...evil, "X-Forwarded-For": ip() }, data: "{}" }));
  expect(o.headers["access-control-allow-origin"]).toBeUndefined();
  const list = await dash("GET", "/api/dashboard/promos");
  expect(list.headers["access-control-allow-origin"]).toBeUndefined();
  expect(list.headers["cache-control"]).toContain("no-store");
});

// ───────────────────────── H6 last: it eats the staff write budget ─────────────────────────

test("H6 generate: a count field cannot mint many codes in one request; the write limiter bounds the rest", async () => {
  const before = (await listPromos()).length;
  const r = await dash("POST", "/api/dashboard/promos", { mode: "generate", percent: 10, count: 1_000_000, quantity: 1000, codes: 500 });
  expect(r.status).toBe(201);
  trackedPromoIds.add(r.json.promo.id);
  expect((await listPromos()).length).toBe(before + 1);
  // burst against the 60/min in-memory write limiter, no retry helper
  const statuses: number[] = [];
  for (let i = 0; i < 70; i++) {
    const x = await toResp(
      await staff.fetch("/api/dashboard/promos", {
        method: "POST",
        headers: ORIGIN,
        data: JSON.stringify({ mode: "generate", percent: 10 }),
      }),
    );
    statuses.push(x.status);
    if (x.status === 201) trackedPromoIds.add(x.json.promo.id);
  }
  const made = statuses.filter((s) => s === 201).length;
  const limited = statuses.filter((s) => s === 429).length;
  console.log(`[H6] burst of 70 generate calls: created=${made} limited=${limited}`);
  test.info().annotations.push({ type: "H6", description: `created=${made} limited=${limited}` });
  expect(made).toBeLessThanOrEqual(60);
  expect(limited).toBeGreaterThan(0);
  await sleep(61_000); // let the staff limiter window clear for the cleanup
});
