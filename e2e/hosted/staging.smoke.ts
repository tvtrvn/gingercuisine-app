import { test, expect } from "@playwright/test";

// Hosted smoke tests against the staging site (npm run e2e:staging).
// Test (c) places a real order on staging's own database.

const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
const bypassHeader: Record<string, string> = bypass
  ? { "x-vercel-protection-bypass": bypass }
  : {};

// The bypass secret goes to the staging host only. Playwright's global extra
// headers would also send it to every third-party origin the pages load.
test.beforeEach(async ({ context, baseURL }) => {
  if (!bypass || !baseURL) return;
  const stagingHost = new URL(baseURL).host;
  await context.route("**/*", (route) => {
    const request = route.request();
    if (new URL(request.url()).host !== stagingHost) return route.continue();
    return route.continue({ headers: { ...request.headers(), ...bypassHeader } });
  });
});

test("home loads and shows the staging marker", async ({ page }) => {
  const res = await page.goto("/");
  expect(res?.status()).toBe(200);
  await expect(
    page.getByRole("status").filter({ hasText: "STAGING" }),
  ).toBeVisible();
});

test("menu has items to add", async ({ page }) => {
  await page.goto("/menu");
  await expect(
    page.getByRole("button", { name: "Add to cart" }).first(),
  ).toBeVisible();
});

test("place a pickup order", async ({ page }) => {
  await page.goto("/menu");
  await page.getByRole("button", { name: "Add to cart" }).first().click();
  // The cart lives in sessionStorage, so it survives this navigation.
  await page.goto("/order");
  // No marker, no order. The host check alone is not enough: a production
  // deployment also has a generated *.vercel.app address. The marker only
  // renders on a Preview build, which the database guard keeps off production.
  await expect(
    page.getByRole("status").filter({ hasText: "STAGING" }),
  ).toBeVisible();
  await page.getByLabel("Name").fill("Staging Smoke");
  await page.getByLabel("Phone").fill("4165550134");
  await page.getByRole("button", { name: "Place pickup order" }).click();
  await expect(
    page.getByRole("heading", { name: "Thank you for your order" }),
  ).toBeVisible({ timeout: 30_000 });
});

test("order API rejects a foreign origin", async ({ request }) => {
  const res = await request.post("/api/order", {
    headers: { Origin: "https://evil.example", ...bypassHeader },
    data: {},
  });
  expect(res.status()).toBe(403);
});
