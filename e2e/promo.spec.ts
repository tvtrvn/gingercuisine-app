import {
  test,
  expect,
  request as playwrightRequest,
  type APIRequestContext,
  type Locator,
  type Page,
} from "@playwright/test";

import {
  PROMO_COPY,
  promoAppliedMessage,
  promoBelowMinMessage,
  promoChangedAtSubmitMessage,
  promoDiscountLabel,
  promoRejectedAtSubmitMessage,
  promoShortByHint,
} from "../lib/promoCart";

// End-to-end law for promo codes (S10). Everything here runs against the REAL
// stack the playwright webServer boots on TEST_DATABASE_URL: codes are seeded
// through the authenticated dashboard API (never a raw DB write), carts are
// built by clicking the storefront, and orders are placed through the same
// POST /api/order a customer uses.
//
// Why this file exists at all: the S7 unit suite runs in node, so it cannot
// bite the two mutations that live in the COMPONENT layer —
//   (b2) PROMO_CHANGED re-presenting at the OLD percent, and
//   (d)  a locally-ineligible promo being SENT at submit instead of neither.
// Both are pinned below (specs 5 and 4), by the total the customer is shown and
// by the captured request payload respectively.
//
// Copy is imported from `lib/promoCart` rather than retyped, so an assertion can
// never quietly drift from the string the customer reads. Money is asserted as
// literal `$X.XX` strings derived by hand (see MONEY below), so a bug in the
// shared money function cannot make the expectation agree with the defect.
//
// 401s for the promos API are already covered in orders.spec.ts — not repeated.

const BASE_URL = "http://localhost:3100";
const ORIGIN = { Origin: BASE_URL };

/**
 * Grilled Chicken Bánh Mì: featured (so it is on /order), $8.95, and the only
 * featured dish with no sizes / add-ons / flavors — its unit price is a
 * constant. Deliberately NOT `pho-beef`: menu.spec.ts leaves a $33.33 price
 * override on that item, and this file runs after it (workers: 1, alphabetical).
 */
const DISH_ID = "banh-mi-chicken";
const DISH_NAME = "Grilled Chicken Bánh Mì";

/**
 * Hand-derived from the money law (discount ceil-to-cent BEFORE tax, tax
 * ceil-to-cent on the reduced base, TAX_RATE 0.13):
 *   1 × $8.95            → tax $1.17, total $10.12
 *   1 × $8.95 −10% $0.90 → base $8.05, tax $1.05, total $9.10
 *   1 × $8.95 −15% $1.35 → base $7.60, tax $0.99, total $8.59
 *   3 × $8.95 = $26.85 −10% $2.69 → base $24.16, tax $3.15, total $27.31
 *   2 × $8.95 = $17.90 (under a $25 minimum) → tax $2.33, total $20.23
 */
const MONEY = {
  one: { subtotal: "$8.95", tax: "$1.17", total: "$10.12" },
  oneAt10: { discount: "$0.90", tax: "$1.05", total: "$9.10" },
  oneAt15: { discount: "$1.35", tax: "$0.99", total: "$8.59" },
  threeAt10: {
    subtotal: "$26.85",
    discount: "$2.69",
    tax: "$3.15",
    total: "$27.31",
  },
  two: { subtotal: "$17.90", tax: "$2.33", total: "$20.23" },
} as const;

/** Numeric twins of the strings above, for the copy helpers that format money. */
const FULL_PRICE_TOTAL = 10.12;
const CHANGED_TOTAL_AT_15 = 8.59;
const MIN_SUBTOTAL = 25;
const SHORT_BY_AT_TWO = 7.1;

// A dev server compiles /order/confirmation and /dashboard/promos on first hit,
// and each money spec places a real order end to end. Headroom for that, not a
// sleep: every wait below is an assertion that retries until it is true.
test.beforeEach(() => {
  test.setTimeout(120_000);
});

// ───────────────────────── codes: seed + cleanup ─────────────────────────

interface SeededPromo {
  id: string;
  code: string;
  percent: number;
  kind: string;
  timesRedeemed: number;
  redeemedByOrderCode: string | null;
}

let codeSeq = 0;

/**
 * Every code this file seeded that has not been deleted yet. Each spec deletes
 * its own in a `finally`, but a spec that TIMES OUT never reaches it (Playwright
 * has already torn its fixtures down), so this set plus the `afterAll` sweep
 * below is what makes "no spec leaves a code behind" true rather than intended.
 */
const seededPromoIds = new Set<string>();

test.afterAll(async () => {
  if (seededPromoIds.size === 0) return;
  const api = await playwrightRequest.newContext({
    baseURL: BASE_URL,
    storageState: "e2e/.auth/dashboard.json",
  });
  try {
    for (const id of seededPromoIds) {
      const res = await api.delete("/api/dashboard/promos", {
        headers: ORIGIN,
        data: { id },
      });
      if (![200, 404].includes(res.status())) {
        console.warn(`[promo e2e] leftover code ${id} not deleted (${res.status()})`);
      }
    }
  } finally {
    seededPromoIds.clear();
    await api.dispose();
  }
});

/**
 * A code no other run (or spec) can collide with. Canonical charset only
 * (`[A-Z0-9]`), well under the 24-char cap. `Date.now()` is fine here — this is
 * a Playwright spec, not a Workflow script.
 */
function uniqueCode(tag: string): string {
  codeSeq += 1;
  return `E2E${tag}${Date.now().toString(36).toUpperCase()}${codeSeq}`.slice(
    0,
    24,
  );
}

async function createSeasonal(
  api: APIRequestContext,
  values: { code: string; percent: number; minSubtotal?: number; label?: string },
): Promise<SeededPromo> {
  const res = await api.post("/api/dashboard/promos", {
    headers: ORIGIN,
    data: { mode: "create", ...values },
  });
  expect(res.status(), `create ${values.code}`).toBe(201);
  return track(((await res.json()) as { promo: SeededPromo }).promo);
}

/** Remember a seeded code so the afterAll sweep can finish what a spec cannot. */
function track(promo: SeededPromo): SeededPromo {
  seededPromoIds.add(promo.id);
  return promo;
}

async function generateSingleUse(
  api: APIRequestContext,
  percent: number,
): Promise<SeededPromo> {
  const res = await api.post("/api/dashboard/promos", {
    headers: ORIGIN,
    data: { mode: "generate", percent },
  });
  expect(res.status(), "generate one-time code").toBe(201);
  return track(((await res.json()) as { promo: SeededPromo }).promo);
}

async function patchPromo(api: APIRequestContext, body: unknown): Promise<void> {
  const res = await api.patch("/api/dashboard/promos", {
    headers: ORIGIN,
    data: body,
  });
  expect(res.status(), `PATCH ${JSON.stringify(body)}`).toBe(200);
}

async function listPromos(api: APIRequestContext): Promise<SeededPromo[]> {
  const res = await api.get("/api/dashboard/promos");
  expect(res.status(), "list promos").toBe(200);
  return ((await res.json()) as { promos: SeededPromo[] }).promos;
}

async function findPromo(
  api: APIRequestContext,
  code: string,
): Promise<SeededPromo> {
  const found = (await listPromos(api)).find((p) => p.code === code);
  expect(found, `promo ${code} in the dashboard list`).toBeTruthy();
  return track(found!);
}

/**
 * Cleanup. `expect.soft` on purpose: a failed delete must be reported, but it
 * must never replace the real assertion failure that sent us into `finally`.
 * 404 counts as clean — the spec's own delete may have run already.
 */
async function removeCode(api: APIRequestContext, id: string): Promise<void> {
  const res = await api.delete("/api/dashboard/promos", {
    headers: ORIGIN,
    data: { id },
  });
  if ([200, 404].includes(res.status())) seededPromoIds.delete(id);
  expect.soft([200, 404], `cleanup DELETE ${id}`).toContain(res.status());
}

// ───────────────────────── request contexts ──────────────────────────────

/** Anonymous (customer) context — the project storageState would sign it in. */
async function anonContext(): Promise<APIRequestContext> {
  return playwrightRequest.newContext({
    baseURL: BASE_URL,
    storageState: { cookies: [], origins: [] },
  });
}

/**
 * The hours in playwright.config.ts are pinned open, so a closed gate here is a
 * broken harness, not a reason to skip: skipping would silently drop the money
 * path from the run.
 */
async function assertOrderingOpen(api: APIRequestContext): Promise<void> {
  const res = await api.get("/api/order/availability");
  expect(res.ok(), "GET /api/order/availability").toBe(true);
  const data = (await res.json()) as { accepting?: boolean };
  expect(
    data.accepting,
    "playwright.config pins HOURS_SCHEDULE always-open — a closed gate would silently skip the money path",
  ).toBe(true);
}

interface OrderResponse {
  orderId: string;
  viewToken: string;
  totals: { subtotal: number; discount: number; tax: number; total: number };
}

async function placeApiOrder(
  api: APIRequestContext,
  name: string,
  promo?: { promoCode: string; promoPercent: number },
  quantity = 1,
): Promise<OrderResponse> {
  const res = await api.post("/api/order", {
    headers: ORIGIN,
    data: {
      items: [{ menuItemId: DISH_ID, quantity }],
      pickupDetails: {
        name,
        phone: "416 967 1111",
        email: "",
        pickupTimeOption: "asap",
      },
      ...(promo ?? {}),
    },
  });
  expect(res.status(), `POST /api/order (${name})`).toBe(201);
  return (await res.json()) as OrderResponse;
}

interface PromoCheckBody {
  valid: boolean;
  percent?: number;
  minSubtotal?: number | null;
  reason?: string;
  discountPreview?: number;
}

/** One live verdict from the public endpoint. Always 200 (the shape carries it). */
async function promoCheck(
  api: APIRequestContext,
  code: string,
  subtotal: number,
): Promise<PromoCheckBody> {
  const res = await api.post("/api/order/promo-check", {
    headers: ORIGIN,
    data: { code, subtotal },
  });
  expect(res.status(), `promo-check ${code}`).toBe(200);
  return (await res.json()) as PromoCheckBody;
}

/**
 * The single-use stamp (`redeemedByOrderCode`) is written fire-and-forget after
 * the 201, and the cancel hook keys on it — so waiting for it is the difference
 * between testing the release and testing a race. A retrying assertion, not a
 * sleep.
 */
async function waitForStamp(
  api: APIRequestContext,
  code: string,
  orderId: string,
): Promise<void> {
  await expect
    .poll(async () => (await findPromo(api, code)).redeemedByOrderCode, {
      message: `promo ${code} stamped with order ${orderId}`,
    })
    .toBe(orderId);
}

// ───────────────────────── storefront helpers ────────────────────────────

/** Collapse every whitespace run so layout line breaks can't move an assertion. */
function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The desktop checkout column: CartSummary + PickupForm live inside it. */
function checkout(page: Page): Locator {
  return page.locator("#checkout-area");
}

/**
 * Every row of a totals block, in DOM order, as normalized text — so an
 * assertion pins the exact strings AND their order (the discount row has to sit
 * BETWEEN Subtotal and Tax on every surface, plan §Client).
 */
async function totalsRows(scope: Locator): Promise<string[]> {
  const block = scope
    .getByText("Subtotal", { exact: true })
    .locator("xpath=../..");
  return (await block.locator("xpath=./*").allInnerTexts()).map(squash);
}

/** First `count` rows of the totals block, retried until they settle. */
async function expectTotals(
  scope: Locator,
  rows: string[],
): Promise<void> {
  await expect
    .poll(async () => (await totalsRows(scope)).slice(0, rows.length), {
      message: `totals rows ${JSON.stringify(rows)}`,
    })
    .toEqual(rows);
}

/** `−$0.90` / `$8.95` → 0.9 / 8.95. */
function moneyValue(row: string): number {
  const match = row.match(/\$(\d+(?:\.\d{2})?)/);
  expect(match, `a dollar amount in "${row}"`).toBeTruthy();
  return Number(match![1]);
}

async function addDish(page: Page, times = 1): Promise<void> {
  const card = page.locator("li[data-fly-card]").filter({ hasText: DISH_NAME });
  for (let i = 0; i < times; i += 1) {
    await card.getByRole("button", { name: "Add to cart" }).click();
  }
}

/** Set the single cart line's quantity with the summary's own +/− controls. */
async function setQuantity(page: Page, quantity: number): Promise<void> {
  const summary = checkout(page);
  const readout = summary.locator('span[aria-live="polite"]').first();
  for (let guard = 0; guard < 20; guard += 1) {
    const current = Number((await readout.innerText()).trim());
    if (current === quantity) return;
    await summary
      .getByRole("button", {
        name: current < quantity ? "Increase quantity" : "Decrease quantity",
      })
      .click();
    await expect(readout).not.toHaveText(String(current));
  }
  throw new Error(`could not reach quantity ${quantity}`);
}

async function applyPromo(page: Page, code: string): Promise<void> {
  const summary = checkout(page);
  const disclosure = summary.getByRole("button", {
    name: "Have a promo code?",
  });
  if (await disclosure.isVisible()) await disclosure.click();
  await summary.getByLabel("Promo code").fill(code);
  await summary.getByRole("button", { name: "Apply" }).click();
}

async function fillPickupDetails(page: Page, name: string): Promise<void> {
  const form = checkout(page);
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Phone", { exact: true }).fill("4169671111");
}

function placeOrderButton(page: Page): Locator {
  return checkout(page).getByRole("button", { name: "Place pickup order" });
}

/** The confirmation URL's orderId, once the browser has actually arrived. */
async function waitForConfirmation(page: Page): Promise<string> {
  // Bounded well under the test timeout: an order the client refused to place
  // must surface as this assertion (with the spec's `finally` still able to
  // delete its code), not as a torn-down test that leaks a promo row.
  await page.waitForURL(/\/order\/confirmation\?/, { timeout: 30_000 });
  const orderId = new URL(page.url()).searchParams.get("orderId");
  expect(orderId, "orderId in the confirmation URL").toBeTruthy();
  return orderId!;
}

// ═════════════════════════ 1. happy path ═════════════════════════════════

test("seasonal 10% code: cart row → order → confirmation → dashboard badge, drawer and reconciliation", async ({
  page,
  request,
}) => {
  const code = uniqueCode("HAPPY");
  const promo = await createSeasonal(request, {
    code,
    percent: 10,
    label: "E2E happy path",
  });
  const customer = `E2E Promo Happy ${Date.now()}`;

  try {
    await assertOrderingOpen(request);

    await page.goto("/order");
    await addDish(page);
    const summary = checkout(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();

    // Full price first, so the discount row is proven to be the promo's doing.
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `Tax (13%) ${MONEY.one.tax}`,
      `Total ${MONEY.one.total}`,
    ]);

    await applyPromo(page, code);
    await expect(summary.getByText(promoAppliedMessage(code, 10))).toBeVisible();

    // The discount row, between Subtotal and Tax, with the U+2212 MINUS SIGN
    // that `promoDiscountLabel` puts in the label and the row's own amount.
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.oneAt10.discount}`,
      `Tax (13%) ${MONEY.oneAt10.tax}`,
      `Total ${MONEY.oneAt10.total}`,
    ]);

    await fillPickupDetails(page, customer);
    await placeOrderButton(page).click();
    const orderId = await waitForConfirmation(page);

    // Confirmation renders the STORED order, server-side.
    await expect(page.getByText(orderId).first()).toBeVisible();
    expect(squash((await totalsRows(page.locator("body"))).join(" | "))).toContain(
      [
        `Subtotal ${MONEY.one.subtotal}`,
        `${promoDiscountLabel(code, 10)} −${MONEY.oneAt10.discount}`,
        `Tax ${MONEY.oneAt10.tax}`,
        `Total ${MONEY.oneAt10.total}`,
      ].join(" | "),
    );

    // Dashboard: badge on the card, row in the drawer, arithmetic reconciles.
    await page.goto("/dashboard");
    const card = page.locator("article").filter({ hasText: orderId });
    await expect(card).toBeVisible();
    await expect(card.getByText("PROMO", { exact: true })).toBeVisible();

    await card.getByRole("button", { name: "View details" }).click();
    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    const drawerRows = (await totalsRows(drawer)).slice(0, 4);
    expect(drawerRows).toEqual([
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.oneAt10.discount}`,
      `Tax ${MONEY.oneAt10.tax}`,
      `Total ${MONEY.oneAt10.total}`,
    ]);

    const [subtotal, discount, tax, total] = drawerRows.map(moneyValue);
    expect(
      Number((subtotal - discount + tax).toFixed(2)),
      "subtotal − discount + tax must reconcile to total",
    ).toBe(total);
  } finally {
    await removeCode(request, promo.id);
  }
});

// ═════════════════════════ 2. single-use lifecycle ═══════════════════════

test("one-time code burns after its order: a second cart is refused, and so is a direct API retry", async ({
  page,
  request,
}) => {
  const promo = await generateSingleUse(request, 10);
  const customer = `E2E Promo Single ${Date.now()}`;

  try {
    await assertOrderingOpen(request);

    await page.goto("/order");
    await addDish(page);
    const summary = checkout(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();

    await applyPromo(page, promo.code);
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(promo.code, 10)} −${MONEY.oneAt10.discount}`,
      `Tax (13%) ${MONEY.oneAt10.tax}`,
      `Total ${MONEY.oneAt10.total}`,
    ]);

    await fillPickupDetails(page, customer);
    await placeOrderButton(page).click();
    await waitForConfirmation(page);

    // A brand new cart. Placing the order cleared the old one AND its code —
    // stated as an assertion so a regression reads as "the cart survived",
    // not as a mystery subtotal.
    await page.goto("/order");
    await expect(
      summary.getByText("Your cart is empty. Browse the menu to add dishes."),
    ).toBeVisible();
    await addDish(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();
    await applyPromo(page, promo.code);

    // The generic failure — a burned code is indistinguishable from a typo.
    await expect(summary.getByText(PROMO_COPY.genericFailure)).toBeVisible();
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `Tax (13%) ${MONEY.one.tax}`,
      `Total ${MONEY.one.total}`,
    ]);

    // And the same refusal below the UI, straight at the order endpoint.
    const anon = await anonContext();
    try {
      const res = await anon.post("/api/order", {
        headers: ORIGIN,
        data: {
          items: [{ menuItemId: DISH_ID, quantity: 1 }],
          pickupDetails: {
            name: `${customer} retry`,
            phone: "416 967 1111",
            email: "",
            pickupTimeOption: "asap",
          },
          promoCode: promo.code,
          promoPercent: 10,
        },
      });
      expect(res.status()).toBe(400);
      expect(await res.json()).toEqual({
        error: "PROMO_INVALID",
        message: "That promo code is no longer available.",
      });
    } finally {
      await anon.dispose();
    }
  } finally {
    await removeCode(request, promo.id);
  }
});

// ═════════════════════════ 3. cancel releases, reopen re-burns ═══════════

test("cancelling a discounted order releases its one-time code; reopening burns it again", async ({
  request,
}) => {
  const promo = await generateSingleUse(request, 10);
  const anon = await anonContext();

  try {
    await assertOrderingOpen(anon);

    const order = await placeApiOrder(
      anon,
      `E2E Promo Cancel ${Date.now()}`,
      { promoCode: promo.code, promoPercent: 10 },
    );
    expect(order.totals.discount).toBeCloseTo(0.9, 2);
    expect(order.totals.total).toBeCloseTo(9.1, 2);

    // Burned: the public endpoint gives the generic answer.
    expect(await promoCheck(anon, promo.code, 8.95)).toEqual({ valid: false });

    // The cancel hook keys on the stamp, which lands after the 201.
    await waitForStamp(request, promo.code, order.orderId);

    const cancelled = await request.patch(
      `/api/dashboard/orders/${order.orderId}`,
      { headers: ORIGIN, data: { orderStatus: "cancelled", expectedStatus: "new" } },
    );
    expect(cancelled.status()).toBe(200);

    // Released — the hooks are awaited inside the PATCH, so this needs no poll.
    const afterCancel = await promoCheck(anon, promo.code, 8.95);
    expect(afterCancel.valid).toBe(true);
    expect(afterCancel.percent).toBe(10);

    const reopened = await request.patch(
      `/api/dashboard/orders/${order.orderId}`,
      { headers: ORIGIN, data: { orderStatus: "new", expectedStatus: "cancelled" } },
    );
    expect(reopened.status()).toBe(200);

    // Re-claimed by the reopen hook: the discount the order still carries is
    // paid for by the code again.
    expect(await promoCheck(anon, promo.code, 8.95)).toEqual({ valid: false });
  } finally {
    await anon.dispose();
    await removeCode(request, promo.id);
  }
});

// ═════════════════════════ 4. minimum subtotal ═══════════════════════════

test("minimum-subtotal code: local gate only, and a below-min cart places UNDISCOUNTED with no promo in the payload", async ({
  page,
  request,
}) => {
  const code = uniqueCode("MIN");
  const promo = await createSeasonal(request, {
    code,
    percent: 10,
    minSubtotal: MIN_SUBTOTAL,
  });
  const customer = `E2E Promo Min ${Date.now()}`;

  // Instrumentation: every promo-check the page spends, and the exact JSON body
  // of the order POST. The payload capture is this spec's reason to exist.
  let promoChecks = 0;
  let orderPayload: Record<string, unknown> | null = null;
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/api/order/promo-check") promoChecks += 1;
    if (path === "/api/order" && req.method() === "POST") {
      orderPayload = req.postDataJSON() as Record<string, unknown>;
    }
  });

  try {
    await assertOrderingOpen(request);

    await page.goto("/order");
    await addDish(page, 2); // $17.90 — under the $25 minimum
    const summary = checkout(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();

    // (a) A FRESH apply under the minimum names the amount and attaches nothing.
    await applyPromo(page, code);
    await expect(
      summary.getByText(promoBelowMinMessage(MIN_SUBTOTAL)),
    ).toBeVisible();
    await expectTotals(summary, [
      `Subtotal ${MONEY.two.subtotal}`,
      `Tax (13%) ${MONEY.two.tax}`,
      `Total ${MONEY.two.total}`,
    ]);
    expect(promoChecks, "one check for the below-min apply").toBe(1);

    // (b) Past the minimum, the same code applies and discounts.
    await setQuantity(page, 3); // $26.85
    await applyPromo(page, code);
    await expectTotals(summary, [
      `Subtotal ${MONEY.threeAt10.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.threeAt10.discount}`,
      `Tax (13%) ${MONEY.threeAt10.tax}`,
      `Total ${MONEY.threeAt10.total}`,
    ]);
    expect(promoChecks, "one more check for the successful apply").toBe(2);

    // (c) Drop below the minimum: the row is replaced by the top-up hint, and
    //     the total goes back to full price — with NO network call.
    await setQuantity(page, 2);
    await expectTotals(summary, [
      `Subtotal ${MONEY.two.subtotal}`,
      promoShortByHint(SHORT_BY_AT_TWO),
      `Tax (13%) ${MONEY.two.tax}`,
      `Total ${MONEY.two.total}`,
    ]);

    // (d) Back above it: the discount returns, still with no further check.
    await setQuantity(page, 3);
    await expectTotals(summary, [
      `Subtotal ${MONEY.threeAt10.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.threeAt10.discount}`,
      `Tax (13%) ${MONEY.threeAt10.tax}`,
      `Total ${MONEY.threeAt10.total}`,
    ]);
    expect(
      promoChecks,
      "the local gate re-decides on cached minSubtotal — quantity changes must never spend a promo-check",
    ).toBe(2);

    // (e) THE MUTATION (S7 "locally-ineligible sends NEITHER"): submit while
    //     under the minimum. The order must be placed at full price, and the
    //     payload must carry no promo at all — sending the code here would earn
    //     a PROMO_INVALID and dead-end an order with nothing wrong with it.
    await setQuantity(page, 2);
    await fillPickupDetails(page, customer);
    await placeOrderButton(page).click();

    // The body is asserted BEFORE the navigation: a promo that leaked into it
    // would also be rejected by the server, and a navigation that never happens
    // is a far less legible failure than the payload itself.
    await expect
      .poll(() => orderPayload, { message: "POST /api/order body captured" })
      .not.toBeNull();
    const payload = orderPayload;
    expect(Object.keys(payload ?? {}).sort()).toEqual(["items", "pickupDetails"]);
    expect(payload ?? {}).not.toHaveProperty("promoCode");
    expect(payload ?? {}).not.toHaveProperty("promoPercent");

    // …and the order really was placed, and stored at full price.
    await waitForConfirmation(page);
    expect(squash((await totalsRows(page.locator("body"))).join(" | "))).toContain(
      [
        `Subtotal ${MONEY.two.subtotal}`,
        `Tax ${MONEY.two.tax}`,
        `Total ${MONEY.two.total}`,
      ].join(" | "),
    );
    expect(promoChecks, "placing the order spends no check either").toBe(2);
  } finally {
    await removeCode(request, promo.id);
  }
});

// ═════════════════════════ 5. PROMO_CHANGED at submit ════════════════════

test("owner edits the percent mid-cart: nothing is placed, the NEW percent and total are re-presented, and the retry stores 15%", async ({
  page,
  request,
}) => {
  const code = uniqueCode("CHG");
  const promo = await createSeasonal(request, { code, percent: 10 });
  const customer = `E2E Promo Changed ${Date.now()}`;

  try {
    await assertOrderingOpen(request);

    await page.goto("/order");
    await addDish(page);
    const summary = checkout(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();

    await applyPromo(page, code);
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.oneAt10.discount}`,
      `Tax (13%) ${MONEY.oneAt10.tax}`,
      `Total ${MONEY.oneAt10.total}`,
    ]);

    // The owner raises it to 15% while this cart is open.
    await patchPromo(request, {
      action: "edit",
      id: promo.id,
      patch: { percent: 15 },
    });

    await fillPickupDetails(page, customer);
    await placeOrderButton(page).click();

    // Not placed. The message names the NEW percent and the NEW total — a
    // client that re-presented at the OLD percent would say $9.10 here.
    await expect(checkout(page).getByRole("alert")).toHaveText(
      promoChangedAtSubmitMessage(code, 15, CHANGED_TOTAL_AT_15),
    );
    expect(page.url()).not.toContain("/order/confirmation");

    // The cart itself moved to 15% too, so the customer reviews what they will
    // actually be charged before the second tap.
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(code, 15)} −${MONEY.oneAt15.discount}`,
      `Tax (13%) ${MONEY.oneAt15.tax}`,
      `Total ${MONEY.oneAt15.total}`,
    ]);

    // One more deliberate tap places it, at 15%.
    await placeOrderButton(page).click();
    await waitForConfirmation(page);
    expect(squash((await totalsRows(page.locator("body"))).join(" | "))).toContain(
      [
        `Subtotal ${MONEY.one.subtotal}`,
        `${promoDiscountLabel(code, 15)} −${MONEY.oneAt15.discount}`,
        `Tax ${MONEY.oneAt15.tax}`,
        `Total ${MONEY.oneAt15.total}`,
      ].join(" | "),
    );

    // Exactly ONE order exists for this customer — the rejected submit really
    // did not place anything.
    const search = await request.get(
      `/api/dashboard/orders/search?q=${encodeURIComponent(customer)}`,
    );
    expect(search.status()).toBe(200);
    const { orders } = (await search.json()) as { orders: { id: string }[] };
    expect(orders).toHaveLength(1);
  } finally {
    await removeCode(request, promo.id);
  }
});

// ═════════════════════════ 6. PROMO_INVALID at submit ════════════════════

test("owner switches the code off mid-cart: nothing is placed, the promo detaches, and the retry places at full price", async ({
  page,
  request,
}) => {
  const code = uniqueCode("OFF");
  const promo = await createSeasonal(request, { code, percent: 10 });
  const customer = `E2E Promo Off ${Date.now()}`;

  try {
    await assertOrderingOpen(request);

    await page.goto("/order");
    await addDish(page);
    const summary = checkout(page);
    await expect(summary.getByText("Total", { exact: true })).toBeVisible();

    await applyPromo(page, code);
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `${promoDiscountLabel(code, 10)} −${MONEY.oneAt10.discount}`,
      `Tax (13%) ${MONEY.oneAt10.tax}`,
      `Total ${MONEY.oneAt10.total}`,
    ]);

    await patchPromo(request, { action: "toggle", id: promo.id, active: false });

    await fillPickupDetails(page, customer);
    await placeOrderButton(page).click();

    await expect(checkout(page).getByRole("alert")).toHaveText(
      promoRejectedAtSubmitMessage(FULL_PRICE_TOTAL),
    );
    expect(page.url()).not.toContain("/order/confirmation");

    // Detached: the applied block is gone, the (empty) field is back — an empty
    // field is what lets the retry through the typed-but-unapplied guard — and
    // the discount row went with it.
    await expect(summary.getByText("Promo code applied:")).toHaveCount(0);
    await expect(summary.getByLabel("Promo code")).toHaveValue("");
    await expectTotals(summary, [
      `Subtotal ${MONEY.one.subtotal}`,
      `Tax (13%) ${MONEY.one.tax}`,
      `Total ${MONEY.one.total}`,
    ]);

    await placeOrderButton(page).click();
    const orderId = await waitForConfirmation(page);
    expect(squash((await totalsRows(page.locator("body"))).join(" | "))).toContain(
      [
        `Subtotal ${MONEY.one.subtotal}`,
        `Tax ${MONEY.one.tax}`,
        `Total ${MONEY.one.total}`,
      ].join(" | "),
    );

    // No discount reached the database, so no badge on the board.
    await page.goto("/dashboard");
    const card = page.locator("article").filter({ hasText: orderId });
    await expect(card).toBeVisible();
    await expect(card.getByText("PROMO", { exact: true })).toHaveCount(0);
  } finally {
    await removeCode(request, promo.id);
  }
});

// ═══════════ 6b. typed-but-unapplied guard (component-layer too) ═════════

test("a code typed but never applied stops the order instead of charging full price silently", async ({
  page,
  request,
}) => {
  // No code is seeded: the guard reads the DOM (`getClientRects` on the visible
  // promo input), so it is another rule the node-only suite cannot reach — and
  // it must fire before any network call.
  let orderPosts = 0;
  page.on("request", (req) => {
    if (new URL(req.url()).pathname === "/api/order" && req.method() === "POST") {
      orderPosts += 1;
    }
  });

  await assertOrderingOpen(request);

  await page.goto("/order");
  await addDish(page);
  const summary = checkout(page);
  await expect(summary.getByText("Total", { exact: true })).toBeVisible();

  await summary.getByRole("button", { name: "Have a promo code?" }).click();
  await summary.getByLabel("Promo code").fill("NEVERAPPLIED");

  await fillPickupDetails(page, `E2E Promo Typed ${Date.now()}`);
  await placeOrderButton(page).click();

  await expect(summary.getByRole("alert")).toHaveText(PROMO_COPY.typedNotApplied);
  expect(orderPosts, "nothing may be sent while the field still holds text").toBe(0);
  await expect(summary.getByLabel("Promo code")).toBeFocused();

  // Clearing the field is the other half of "Apply or clear…".
  await summary.getByLabel("Promo code").fill("");
  await placeOrderButton(page).click();
  await waitForConfirmation(page);
  expect(orderPosts).toBe(1);
});

// ═════════════════════════ 7. dashboard surfaces ═════════════════════════

test("/dashboard/promos: Active and Off chips, and times-used counts a real discounted order", async ({
  page,
  request,
}) => {
  const activeCode = uniqueCode("CHIPON");
  const offCode = uniqueCode("CHIPOFF");
  const active = await createSeasonal(request, {
    code: activeCode,
    percent: 10,
    label: "E2E active chip",
  });
  const off = await createSeasonal(request, { code: offCode, percent: 20 });
  const anon = await anonContext();

  try {
    await patchPromo(request, { action: "toggle", id: off.id, active: false });

    await page.goto("/dashboard/promos");
    const activeRow = page.getByTestId(`promo-${active.id}`);
    const offRow = page.getByTestId(`promo-${off.id}`);

    await expect(activeRow).toBeVisible();
    await expect(activeRow.getByText("Active", { exact: true })).toBeVisible();
    await expect(activeRow.getByText("Seasonal", { exact: true })).toBeVisible();
    // The counter's label is uppercased by CSS, which innerText honours.
    expect(squash(await activeRow.innerText())).toMatch(/times used 0/i);

    await expect(offRow.getByText("Off", { exact: true })).toBeVisible();

    // A real discounted order, then the count the owner reads as a leak detector.
    await assertOrderingOpen(anon);
    await placeApiOrder(anon, `E2E Promo Chip ${Date.now()}`, {
      promoCode: activeCode,
      promoPercent: 10,
    });
    // The seasonal increment is fire-and-forget behind the 201.
    await expect
      .poll(async () => (await findPromo(request, activeCode)).timesRedeemed, {
        message: "seasonal timesRedeemed reaches 1",
      })
      .toBe(1);

    await page.reload();
    expect(squash(await activeRow.innerText())).toMatch(/times used 1/i);
    // A seasonal code never burns: still Active after being redeemed.
    await expect(activeRow.getByText("Active", { exact: true })).toBeVisible();
  } finally {
    await anon.dispose();
    await removeCode(request, active.id);
    await removeCode(request, off.id);
  }
});

test("/dashboard/promos: generate shows the monospace panel, the Used chip wins, Release un-burns, and history records both", async ({
  page,
  request,
}) => {
  let promoId: string | null = null;
  const anon = await anonContext();

  try {
    await page.goto("/dashboard/promos");
    await page.getByRole("button", { name: "Generate one-time code" }).click();
    await page.getByLabel("Discount %").fill("10");
    await page.getByRole("button", { name: "Generate code" }).click();

    // The panel is the guarantee (iPad clipboard writes fail): big, selectable,
    // and genuinely monospaced — measured, not eyeballed.
    const panel = page.locator("p.select-all");
    await expect(panel).toBeVisible();
    const shown = squash(await panel.innerText());
    expect(shown).toMatch(/^GC-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const fontFamily = await panel.evaluate(
      (el) => getComputedStyle(el).fontFamily,
    );
    expect(fontFamily).toMatch(/mono/i);

    const canonical = shown.replace(/-/g, "");
    const promo = await findPromo(request, canonical);
    promoId = promo.id;
    expect(promo.kind).toBe("single_use");

    // Burn it on a real order, and wait for the stamp the row renders.
    await assertOrderingOpen(anon);
    const order = await placeApiOrder(
      anon,
      `E2E Promo Release ${Date.now()}`,
      { promoCode: canonical, promoPercent: 10 },
    );
    await waitForStamp(request, canonical, order.orderId);

    await page.reload();
    const row = page.getByTestId(`promo-${promo.id}`);
    await expect(row).toBeVisible();
    // Chip precedence: the row is still active and unexpired, and still reads
    // "Used" — the state that explains current customer-facing behavior.
    await expect(row.getByText("Used", { exact: true })).toBeVisible();
    await expect(row.getByText("Active", { exact: true })).toHaveCount(0);
    expect(squash(await row.innerText())).toContain(
      `Used on order ${order.orderId}`,
    );

    page.once("dialog", (dialog) => dialog.accept());
    await row.getByRole("button", { name: "Release for reuse" }).click();
    await expect(page.getByRole("status")).toHaveText(
      `${shown} can be used again.`,
    );
    await expect(row.getByText("Active", { exact: true })).toBeVisible();
    await expect(row.getByText("Used", { exact: true })).toHaveCount(0);

    // …and the customer-facing endpoint agrees the code is live again.
    const recheck = await promoCheck(anon, canonical, 8.95);
    expect(recheck.valid).toBe(true);
    expect(recheck.percent).toBe(10);

    await page.getByRole("link", { name: /change history/i }).click();
    await expect(page).toHaveURL(/\/dashboard\/promos\/history/);
    const generated = page
      .locator("ul > li")
      .filter({ hasText: `generated one-time code ${shown}` });
    await expect(generated).toHaveCount(1);
    // `exact` so the action badge is matched, not the summary sentence that
    // starts with the same word (getByText is a case-insensitive substring).
    await expect(generated.getByText("Generated", { exact: true })).toBeVisible();

    const released = page
      .locator("ul > li")
      .filter({ hasText: `released ${shown} for reuse` });
    await expect(released).toHaveCount(1);
    await expect(released.getByText("Released", { exact: true })).toBeVisible();
    await expect(released).toContainText(`order ${order.orderId}`);
  } finally {
    await anon.dispose();
    if (promoId) await removeCode(request, promoId);
  }
});
