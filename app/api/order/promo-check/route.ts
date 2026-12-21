import { TAX_RATE } from "@/lib/config";
import { computeCartTotals } from "@/lib/pricing";
import { isPromoRedeemable, normalizePromoCode } from "@/lib/promo";
import { findPromoByCode } from "@/lib/promoStore";
import {
  getClientIp,
  promoCheckRateLimit,
  retryAfterSeconds,
} from "@/lib/rateLimit";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import { MAX_PROMO_CODE_LEN } from "@/lib/validation";
import type { PromoCode } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

export const runtime = "nodejs";

/**
 * Public promo-code preview. Answers "would this code work on a cart this
 * size, and what would it take off?" so the checkout can show the discount
 * row before the customer submits.
 *
 * READ-ONLY BY CONSTRUCTION: one `findUnique`, no claim, no counter, no
 * write of any kind. Burning a single-use code happens exactly once, in the
 * order POST (plan §"Claim protocol") — this endpoint must never be able to
 * spend one, and never stores what it was asked about.
 *
 * The answer is advisory. `POST /api/order` re-derives the subtotal from the
 * trusted menu and re-runs the identical `isPromoRedeemable` +
 * `computeCartTotals` pair, so nothing here can authorize a discount.
 *
 * ORACLE PARITY with the order POST: every dead code — unknown, inactive,
 * expired, not yet started, already burned — gets one byte-identical
 * `{valid: false}` at the same status. The real reason is logged server-side.
 */

// A sanity ceiling on the previewed cart, not a business rule — the real cart
// is bounded by the order route's line limit and priced from the menu.
const MAX_SUBTOTAL = 10_000;

// Kept in this file rather than `lib/validation.ts`: S4's scope is this route.
const promoCheckSchema = z.object({
  code: z.string().trim().max(MAX_PROMO_CODE_LEN),
  // CLIENT-CLAIMED and advisory. A customer who inflates this buys themselves
  // a wrong preview and nothing else: the order POST judges `minSubtotal`
  // against the subtotal IT computed from the menu. zod 4's `z.number()`
  // already rejects NaN and ±Infinity, so no `.finite()` is needed.
  subtotal: z.number().min(0).max(MAX_SUBTOTAL),
});

// A verdict must never be cached — the answer depends on a row the owner can
// edit at any moment, and on a cart that changes between keystrokes. Set on
// EVERY response so the headers can't become a side channel either.
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * The one generic answer. Byte-identical for every failure mode so this
 * endpoint cannot be used to discover which codes exist or how one died.
 */
function invalid(): NextResponse {
  return NextResponse.json(
    { valid: false },
    { status: 200, headers: NO_STORE },
  );
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json(
      { error: "Forbidden" },
      { status: 403, headers: NO_STORE },
    );
  }

  const rl = await promoCheckRateLimit.limit(`promo:${getClientIp(req)}`);
  if (!rl.success) {
    return NextResponse.json(
      { error: "Too many requests." },
      {
        status: 429,
        headers: {
          ...NO_STORE,
          "Retry-After": String(retryAfterSeconds(rl.reset)),
        },
      },
    );
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body." },
      { status: 400, headers: NO_STORE },
    );
  }

  const parsed = promoCheckSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.flatten() },
      { status: 400, headers: NO_STORE },
    );
  }

  const { code, subtotal } = parsed.data;

  const canonical = normalizePromoCode(code);
  if (canonical === null) {
    // The raw input never reaches the log — it is unsanitized text.
    console.warn("[promo-check] reject code=<malformed> reason=malformed");
    return invalid();
  }

  let promo: PromoCode | null;
  try {
    promo = await findPromoByCode(canonical);
  } catch (error) {
    // A lookup that could not run is NOT a verdict. Answering `{valid: false}`
    // here would tell a customer their live code is dead while the order POST
    // still honours it; a 5xx tells the client "unknown, try again" instead.
    console.error("[promo-check] lookup failed:", error);
    return NextResponse.json(
      { error: "Could not check that promo code right now." },
      { status: 503, headers: NO_STORE },
    );
  }

  if (!promo) {
    console.warn(`[promo-check] reject code=${canonical} reason=unknown_code`);
    return invalid();
  }

  const redeemable = isPromoRedeemable(promo, new Date(), subtotal);
  if (!redeemable.ok) {
    console.warn(
      `[promo-check] reject code=${canonical} reason=${redeemable.reason}`,
    );
    // THE ONE CARVE-OUT (owner ruling #9). `below_min` is last in
    // `isPromoRedeemable`'s precedence, so it only ever fires for an otherwise
    // LIVE code — naming it leaks nothing to someone who already holds a
    // working code, and it is the only rejection the customer can act on.
    // Data only: the "add $X more" wording belongs to the client.
    if (redeemable.reason === "below_min") {
      return NextResponse.json(
        { valid: false, reason: "below_min", minSubtotal: promo.minSubtotal },
        { status: 200, headers: NO_STORE },
      );
    }
    return invalid();
  }

  return NextResponse.json(
    {
      valid: true,
      percent: promo.percent,
      // Handed back so the client can re-check the threshold locally on every
      // cart change instead of re-hitting this endpoint (and its limit).
      minSubtotal: promo.minSubtotal,
      // THE SHARED MONEY FUNCTION — never a second percent implementation.
      // One synthetic line priced at the claimed subtotal reproduces exactly
      // what `computeCartTotals` does to a real cart, so the preview and the
      // amount the order POST charges come from the same rounding law
      // (fractional cents round UP, in the customer's favour). Only
      // `.discount` is meaningful here; this cart's tax/total are not real.
      discountPreview: computeCartTotals(
        [{ unitPrice: subtotal, quantity: 1 }],
        TAX_RATE,
        promo.percent,
      ).discount,
    },
    { status: 200, headers: NO_STORE },
  );
}
