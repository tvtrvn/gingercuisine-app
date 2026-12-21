import { randomUUID } from "node:crypto";
import { generateOrderCode } from "@/lib/orderCode";
import { getOrderingAvailability } from "@/lib/orderingStatus";
import { getMenuItems } from "@/lib/menuStore";
import { createOrder } from "@/lib/orderStore";
import { PricingError, priceCart } from "@/lib/pricing";
import { isPromoRedeemable, normalizePromoCode } from "@/lib/promo";
import {
  claimSingleUse,
  findPromoByCode,
  recordSeasonalRedemption,
  releaseSingleUseByClaimToken,
  stampRedeemedOrderCode,
} from "@/lib/promoStore";
import {
  getClientIp,
  orderRateLimit,
  retryAfterSeconds,
} from "@/lib/rateLimit";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import { orderRequestSchema } from "@/lib/validation";
import { Prisma, type PromoCode } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

const SINGLE_USE = "single_use";

/**
 * Every promo rejection tells the customer the same thing, whatever the real
 * reason was. `/api/order/promo-check` answers identically, so neither
 * endpoint can be used as an oracle for which codes exist or how one died —
 * the reason is logged server-side instead.
 */
function promoUnavailable(): NextResponse {
  return NextResponse.json(
    {
      error: "PROMO_INVALID",
      message: "That promo code is no longer available.",
    },
    { status: 400 },
  );
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const rl = await orderRateLimit.limit(`ip:${getClientIp(req)}`);
  if (!rl.success) {
    return NextResponse.json(
      {
        error:
          "You're placing orders too quickly. Please wait a moment and try again.",
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(retryAfterSeconds(rl.reset)),
        },
      },
    );
  }

  // Authoritative ordering gate: closed hours AND the staff pause toggle.
  // Doing this before parsing/pricing keeps closed-time POSTs cheap, and
  // before the same-origin error (which already ran above) ensures the
  // browser sees a clear 503 + message so we can show it inline. We still
  // rely on this check even though the client also has a banner — never
  // trust the client to enforce business hours.
  const availability = await getOrderingAvailability();
  if (!availability.accepting) {
    return NextResponse.json(
      {
        error:
          availability.message ??
          "We're not accepting online orders right now.",
        reason: availability.reason ?? "closed",
        availability,
      },
      { status: 503 },
    );
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  // Set just BEFORE the claim is sent (the write can land and its reply still
  // be lost), cleared only when the claim reports "lost" — the `finally`
  // below is the one place that releases it.
  let claimToken: string | null = null;
  // The code the claim burned, for the release-FAILED log line: the token is
  // a server-only secret (it can un-burn the row) and never belongs in a log.
  let claimedCode: string | null = null;
  let orderPlaced = false;

  try {
    const parsed = orderRequestSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.flatten() },
        { status: 400 },
      );
    }

    const { items: selections, pickupDetails, promoCode, promoPercent } =
      parsed.data;

    // A request carrying no promo code reads the PromoCode collection ZERO
    // times and behaves exactly as it did before promo codes existed (plan
    // §"Standing constraints"): every promo step below hangs off `applied`.
    let applied: { code: string; promo: PromoCode } | null = null;
    // A malformed or unknown code is only ANSWERED after the cart is priced.
    // Answering here would let a cart that cannot be priced tell an unknown
    // code (PROMO_INVALID) from one that exists in any state (pricing error)
    // — an existence oracle that never even creates an order.
    let promoRejected = false;
    if (promoCode !== undefined) {
      const canonical = normalizePromoCode(promoCode);
      if (canonical === null) {
        // The raw input never reaches the log — it is unsanitized text.
        console.warn("[promo] reject code=<malformed> reason=malformed");
        promoRejected = true;
      } else {
        const promo = await findPromoByCode(canonical);
        if (promo) {
          applied = { code: canonical, promo };
        } else {
          console.warn(`[promo] reject code=${canonical} reason=unknown_code`);
          promoRejected = true;
        }
      }
    }

    let priced;
    try {
      priced = priceCart(
        selections,
        await getMenuItems(),
        applied?.promo.percent,
      );
    } catch (err) {
      if (err instanceof PricingError) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }

    if (promoRejected) return promoUnavailable();

    const now = new Date();
    if (applied) {
      // Judged against the subtotal the SERVER just derived (pre-discount by
      // construction), never a number the client sent.
      const redeemable = isPromoRedeemable(applied.promo, now, priced.subtotal);
      if (!redeemable.ok) {
        console.warn(
          `[promo] reject code=${applied.code} reason=${redeemable.reason}`,
        );
        return promoUnavailable();
      }

      // The owner edited the code after this cart displayed it. The client
      // re-presents the corrected total and the customer submits again — we
      // never silently charge a total they did not see. Checked only AFTER
      // the redeemability gate: on a dead code PROMO_CHANGED would be both
      // an existence-and-percent oracle and a re-present → reject dead end
      // (S3 validator finding). PROMO_CHANGED is for LIVE codes only.
      if (applied.promo.percent !== promoPercent) {
        return NextResponse.json(
          {
            error: "PROMO_CHANGED",
            percent: applied.promo.percent,
            // The client caches minSubtotal for its local gate; sending the
            // current value with the new percent keeps that cache truthful
            // (S7 validator: a stale minimum silently withheld a discount).
            minSubtotal: applied.promo.minSubtotal,
          },
          { status: 400 },
        );
      }

      if (applied.promo.kind === SINGLE_USE) {
        // Burned ONCE, before the retry loop: the orderCode does not exist
        // yet (the loop mints it), so the claim is keyed on a random nonce and
        // the order is stamped onto the row afterwards.
        const token = randomUUID();
        claimToken = token;
        claimedCode = applied.code;
        const claim = await claimSingleUse(applied.code, token, now);
        if (claim === "lost") {
          // Nothing was burned under this token: there is nothing to release.
          claimToken = null;
          claimedCode = null;
          console.warn(`[promo] claim-lost code=${applied.code}`);
          return promoUnavailable();
        }
      }
    }

    let order: Awaited<ReturnType<typeof createOrder>> | undefined;
    let lastDup: unknown;

    for (let attempt = 0; attempt < 3; attempt++) {
      const orderCode = generateOrderCode();
      try {
        order = await createOrder({
          orderCode,
          items: priced.items,
          pickupDetails,
          subtotal: priced.subtotal,
          tax: priced.tax,
          total: priced.total,
          discount: priced.discount,
          promoCode: applied?.code,
          promoPercent: applied?.promo.percent,
        });
        break;
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === "P2002"
        ) {
          lastDup = err;
          continue;
        }
        throw err;
      }
    }

    if (!order) {
      console.error("[/api/order] orderCode collision after retries:", lastDup);
      return NextResponse.json(
        { error: "Could not assign an order number. Please try again." },
        { status: 503 },
      );
    }

    orderPlaced = true;

    // Awaited but never fatal: the order exists and the 201 goes out whatever
    // these do. They are awaited because a serverless host may freeze the
    // function once the response is sent, and a write still in flight then
    // never lands. A single-use row is linked to the order it paid for (the
    // staff-cancel release keys on that link); a seasonal row just counts.
    if (applied) {
      try {
        if (claimToken) {
          await stampRedeemedOrderCode(claimToken, order.id);
        } else {
          await recordSeasonalRedemption(applied.code, now);
        }
      } catch (err) {
        console.error("[promo] post-order stamp/count failed:", err);
      }
    }

    return NextResponse.json(
      {
        orderId: order.id,
        viewToken: order.viewToken,
        totals: order.totals,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
      },
      { status: 201 },
    );
  } catch (error) {
    console.error("[/api/order] error:", error);
    return NextResponse.json(
      { error: "Something went wrong while creating the order." },
      { status: 500 },
    );
  } finally {
    // The ONLY release site. Every exit above — the 503 collision branch, the
    // 500 catch, and any branch a later change adds — passes through here, so
    // a burned code can never survive an order that was not placed.
    if (claimToken && !orderPlaced) {
      try {
        await releaseSingleUseByClaimToken(claimToken);
      } catch (releaseError) {
        console.error(
          `[promo] release-FAILED code=${claimedCode} — the code stays burned until staff release it:`,
          releaseError,
        );
      }
    }
  }
}
