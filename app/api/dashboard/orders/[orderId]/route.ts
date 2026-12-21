import { randomUUID } from "node:crypto";
import {
  getOrderById,
  OrderStatusConflictError,
  updateOrder,
} from "@/lib/orderStore";
import { formatPromoCode } from "@/lib/promo";
import { appendPromoAudit } from "@/lib/promoAudit";
import {
  claimSingleUse,
  findPromoByCode,
  releaseSingleUseByOrderCode,
  stampRedeemedOrderCode,
} from "@/lib/promoStore";
import {
  dashboardRateLimitKey,
  dashboardReadRateLimit,
  dashboardWriteRateLimit,
  retryAfterSeconds,
} from "@/lib/rateLimit";
import { requireDashboardApi } from "@/lib/requireDashboardSession";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import type { Order, OrderStatus } from "@/lib/types";
import { orderUpdateSchema } from "@/lib/validation";
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

const SINGLE_USE = "single_use";

interface RouteParams {
  params: Promise<{ orderId: string }>;
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  const rl = await dashboardReadRateLimit.limit(await dashboardRateLimitKey(req));
  if (!rl.success) {
    return NextResponse.json(
      { error: "Too many requests. Please slow down." },
      {
        status: 429,
        headers: { "Retry-After": String(retryAfterSeconds(rl.reset)) },
      },
    );
  }

  const { orderId } = await params;
  const order = await getOrderById(orderId);
  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json({ order });
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  // Also the audit actor for anything the promo hooks below log — same
  // hashed-session fingerprint the promos route records.
  const actor = await dashboardRateLimitKey(req);
  const rl = await dashboardWriteRateLimit.limit(actor);
  if (!rl.success) {
    return NextResponse.json(
      { error: "Too many updates in a short time. Slow down a bit." },
      {
        status: 429,
        headers: {
          "Retry-After": String(retryAfterSeconds(rl.reset)),
        },
      },
    );
  }

  const { orderId } = await params;
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = orderUpdateSchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const { expectedStatus, ...fields } = parsed.data;

  // The promo hooks need the status this order held BEFORE the write. When the
  // client sends a compare-and-set guard the database proves it — `updateOrder`
  // only lands on a row still at `expectedStatus` — so it costs nothing. When
  // it doesn't (the dashboard always does; the API does not require it), the
  // result cannot tell us and the order is read once. A request that changes no
  // status at all (a staff note) pays for neither.
  let priorStatus: OrderStatus | undefined = expectedStatus;
  if (priorStatus === undefined && fields.orderStatus !== undefined) {
    priorStatus = await readPriorStatus(orderId);
  }

  let updated;
  try {
    updated = await updateOrder(orderId, fields, { expectedStatus });
  } catch (error) {
    if (error instanceof OrderStatusConflictError) {
      return NextResponse.json(
        {
          error: "This order was changed on another device.",
          order: error.current,
        },
        { status: 409 },
      );
    }
    console.error("[/api/dashboard/orders/[orderId]] update failed:", error);
    return NextResponse.json(
      { error: "Something went wrong while updating the order." },
      { status: 500 },
    );
  }
  if (!updated) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  // ONLY here: past the 409 and the 404, AND only when the request actually
  // asked for a status change — a note-only edit on an already-cancelled order
  // must not re-run the cancel hook against an undefined priorStatus (S8+S9
  // validator MINOR-1: that fired a spurious release + a release_failed
  // goose-chase). Awaited rather than floated so no promo write outlives the
  // request, and it swallows its own failures — a promo hook may cost a log
  // line and an audit entry, never the staff's successful status change.
  if (fields.orderStatus !== undefined) {
    await runPromoLifecycleHooks(updated, priorStatus, actor);
  }

  return NextResponse.json({ order: updated });
}

/** Best-effort: a failed read costs the promo hooks, never the status change. */
async function readPriorStatus(
  orderId: string,
): Promise<OrderStatus | undefined> {
  try {
    return (await getOrderById(orderId))?.orderStatus;
  } catch (error) {
    console.error(
      "[/api/dashboard/orders/[orderId]] prior-status read failed:",
      error,
    );
    return undefined;
  }
}

/**
 * The promo lifecycle that hangs off a landed status change (plan §"Claim
 * protocol" 6–7). It lives in the route, not in `orderStore`: the store stays
 * promo-ignorant, and the route is the layer that knows the write actually
 * landed.
 *
 * Never throws — see the call site.
 */
async function runPromoLifecycleHooks(
  order: Order,
  priorStatus: OrderStatus | undefined,
  actor: string,
): Promise<void> {
  // An order that carried no code does no promo work and reads the PromoCode
  // collection ZERO times — the same standing constraint the order POST keeps.
  const code = order.promoCode;
  if (code === undefined) return;

  try {
    if (order.orderStatus === "cancelled") {
      // Cancelling an already-cancelled order changed nothing, so there is
      // nothing to give back and the first cancel already logged its outcome.
      if (priorStatus === "cancelled") return;
      await releaseAfterCancel(order, code, actor);
      return;
    }
    // Reopen — only ever FROM cancelled, and only when we KNOW it was: a
    // re-claim burns a one-time code, so it never runs on a guess.
    if (priorStatus === "cancelled") {
      await reclaimAfterReopen(order, code, actor);
    }
  } catch (error) {
    console.error(
      `[promo] lifecycle hook failed after status change on order ${order.id}:`,
      error,
    );
  }
}

/**
 * Hand a one-time code back after staff cancelled the order that burned it.
 *
 * `releaseSingleUseByOrderCode` is keyed on `redeemedByOrderCode`, which only a
 * single-use claim ever stamps — so an order that used a SEASONAL code matches
 * nothing here and costs one no-op write, no PromoCode read.
 */
async function releaseAfterCancel(
  order: Order,
  code: string,
  actor: string,
): Promise<void> {
  // `Order.id` IS the orderCode (orderStore's `dbToOrder`) — the value the
  // post-create stamp wrote onto the row.
  const released = await releaseSingleUseByOrderCode(order.id);
  const shown = formatPromoCode(code);

  if (released) {
    await appendPromoAudit({
      action: "released",
      summary: `released ${shown} — order ${order.id} was cancelled`,
      actor,
    });
    return;
  }

  // Nothing matched, for one of two very different reasons, and only one of
  // them is a problem: a seasonal code never carries `redeemedByOrderCode`
  // (it never burns), so this is its normal silent no-op; a single-use code
  // lands here when the post-create stamp never landed (S2 store note), and
  // then a real one-time code stays burned until staff press Release. Telling
  // the two apart needs `kind`, and `order.promoCode` alone cannot say — so
  // ONE read, taken only on this path: a cancel, of an order that carried a
  // code, whose release already came back empty. Reading before the release
  // instead would spend that read on every successful release too.
  const promo = await findPromoByCode(code);
  if (promo?.kind !== SINGLE_USE) return;

  console.error(
    `[promo] cancel-release found nothing to release order=${order.id}`,
  );
  await appendPromoAudit({
    action: "release_failed",
    summary: `could not release ${shown} after order ${order.id} was cancelled — release it by hand to give it back`,
    actor,
  });
}

/**
 * Staff reopened a cancelled order, so the code it was paid with has to be
 * burned again. The order's money is an immutable snapshot (plan §8): whatever
 * happens to the code, the totals stay exactly as the customer saw them.
 */
async function reclaimAfterReopen(
  order: Order,
  code: string,
  actor: string,
): Promise<void> {
  const promo = await findPromoByCode(code);
  // Seasonal codes are counted, never claimed — `timesRedeemed` is a gross
  // count of orders placed, so a reopen owes it nothing. A deleted row has
  // nothing to re-claim either.
  if (promo?.kind !== SINGLE_USE) return;

  const shown = formatPromoCode(code);

  // Still burned by THIS order: the cancel-release never landed (it already
  // logged `release_failed`). Nothing was lost and nothing needs claiming — a
  // "failed" line here would send staff hunting a problem that isn't there.
  if (promo.redeemedAt !== null && promo.redeemedByOrderCode === order.id) {
    return;
  }

  const token = randomUUID();
  const claim = await claimSingleUse(code, token, new Date());
  if (claim === "lost") {
    // Another customer took the code while this order sat cancelled, or it has
    // since expired / been switched off. The order keeps its discount; the
    // audit history is where staff see that it happened.
    console.error(
      `[promo] reopen-reclaim lost code=${code} order=${order.id}`,
    );
    await appendPromoAudit({
      action: "reopen_reclaim_failed",
      summary: `could not re-claim ${shown} for reopened order ${order.id} — the order keeps its discount`,
      actor,
    });
    return;
  }

  // Re-link the row to the order so a LATER cancel can release it again;
  // losing this stamp costs only that, and staff can release by hand.
  if (!(await stampRedeemedOrderCode(token, order.id))) {
    console.error(`[promo] reopen-stamp missed code=${code} order=${order.id}`);
  }
  await appendPromoAudit({
    action: "reclaimed",
    summary: `re-claimed ${shown} for reopened order ${order.id}`,
    actor,
  });
}
