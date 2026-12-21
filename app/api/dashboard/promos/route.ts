import { NextResponse, type NextRequest } from "next/server";
import type { PromoCode } from "@prisma/client";
import { z } from "zod";

import { HOURS_TIMEZONE } from "@/lib/hours";
import { formatPromoCode, normalizePromoCode } from "@/lib/promo";
import { appendPromoAudit, type PromoFieldChange } from "@/lib/promoAudit";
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
  dashboardRateLimitKey,
  dashboardReadRateLimit,
  dashboardWriteRateLimit,
  retryAfterSeconds,
} from "@/lib/rateLimit";
import { requireDashboardApi } from "@/lib/requireDashboardSession";
import { isSameOrigin } from "@/lib/requireSameOrigin";
import { MAX_PROMO_CODE_LEN } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Promo-code management for the owner dashboard. Same five-step preamble as
 * `/api/dashboard/menu` on every mutating handler — same-origin → session →
 * actor → write limit → Zod — and every mutation leaves a capped audit entry.
 *
 * THIS IS THE TIMEZONE WRITE BOUNDARY (plan §Endpoints). The owner thinks in
 * Toronto DAYS ("this code works through Aug 31"); the database stores UTC
 * INSTANTS, and every read path — `isPromoRedeemable`, the claim filter —
 * compares instants only. The conversion happens here, once, and nowhere else.
 */

// ---- Toronto day ⇄ UTC instant ----

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface WallClock {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The restaurant-local wall clock at `instant` (same mechanism as lib/hours.ts). */
function zonedWallClock(instant: Date): WallClock {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: HOURS_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(instant);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const read = (type: string) => Number(map[type] ?? "0");
  // `hour12: false` renders midnight as "24" on this engine (lib/hours.ts hits
  // the same thing); the date parts still name that day, so 24 → 0 is right.
  const hour = read("hour");
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: hour === 24 ? 0 : hour,
    minute: read("minute"),
    second: read("second"),
  };
}

/**
 * How far the restaurant's clock is from UTC at `instant`, in ms (negative in
 * Toronto: −4h on EDT, −5h on EST). READ from the platform's timezone data,
 * never hardcoded — DST moves it twice a year.
 */
function zoneOffsetMs(instant: Date): number {
  const w = zonedWallClock(instant);
  const asIfUtc = Date.UTC(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second,
  );
  // The formatter has no sub-second field, so compare against a whole second.
  return asIfUtc - (instant.getTime() - instant.getMilliseconds());
}

/**
 * THE conversion: a Toronto wall-clock time on `day` ("YYYY-MM-DD") as a UTC
 * instant.
 *
 * Two passes, because the offset depends on the answer: the first pass reads
 * the offset at the naive instant, the second re-reads it at the corrected one.
 * Defensive: for Toronto's actual transition times the two passes agree at
 * every 00:00 / 23:59:59.999 boundary (verified exhaustively over 2026–2027),
 * but the second pass is what makes that a property of the math rather than
 * of this particular timezone's transition schedule.
 */
function torontoWallClockToUtc(
  day: string,
  hour: number,
  minute: number,
  second: number,
  ms: number,
): Date {
  const [year, month, date] = day.split("-").map(Number);
  const naive = Date.UTC(year, month - 1, date, hour, minute, second, ms);
  const firstPass = naive - zoneOffsetMs(new Date(naive));
  return new Date(naive - zoneOffsetMs(new Date(firstPass)));
}

/** 00:00:00.000 Toronto on `day`. */
function torontoStartOfDay(day: string): Date {
  return torontoWallClockToUtc(day, 0, 0, 0, 0);
}

/**
 * 23:59:59.999 Toronto on `day` — what "works through Aug 31" means. The window
 * check is inclusive at both ends (`isPromoRedeemable`), so a code with this
 * instant is live for every second of that Toronto day and dead the next.
 */
function torontoEndOfDay(day: string): Date {
  return torontoWallClockToUtc(day, 23, 59, 59, 999);
}

/** The Toronto day an instant falls on ("2026-08-31"), for audit lines. */
function torontoDayLabel(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: HOURS_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(instant);
}

/** Rejects `2026-02-30` and friends: the parts have to survive a round trip. */
function isRealCalendarDay(day: string): boolean {
  const [year, month, date] = day.split("-").map(Number);
  const probe = new Date(Date.UTC(year, month - 1, date));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === date
  );
}

// ---- Request bodies ----

const MAX_LABEL_LEN = 80;
const MAX_MIN_SUBTOTAL = 10_000;

// Mongo ObjectId hex. Anything else can't be a row, and a malformed id would
// otherwise reach Prisma as a raw validation throw (a 500 for a 404 case).
const promoIdSchema = z.string().regex(/^[0-9a-f]{24}$/, "Unknown promo code.");

const promoDaySchema = z
  .string()
  .regex(DAY_PATTERN, "Use a date like 2026-08-31.")
  .refine(isRealCalendarDay, "That date doesn't exist.");

const percentSchema = z
  .number()
  .int("Use a whole number, like 15.")
  .min(1, "A discount has to be at least 1%.")
  .max(100, "A discount can't be more than 100%.");

const labelSchema = z.string().trim().max(MAX_LABEL_LEN);
const minSubtotalSchema = z.number().positive().max(MAX_MIN_SUBTOTAL);

/** Raw (pre-normalization) cap, shared with the public promo-check route. */
const rawCodeSchema = z.string().trim().min(1).max(MAX_PROMO_CODE_LEN);

const promoCreateBodySchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("create"),
    code: rawCodeSchema,
    label: labelSchema.optional(),
    percent: percentSchema,
    minSubtotal: minSubtotalSchema.optional(),
    startsAt: promoDaySchema.optional(),
    expiresAt: promoDaySchema.optional(),
  }),
  z.object({
    // The generator mints the code itself (40 bits of crypto randomness), so
    // there is nothing to type and nothing to collide with by accident.
    mode: z.literal("generate"),
    label: labelSchema.optional(),
    percent: percentSchema,
    expiresAt: promoDaySchema.optional(),
  }),
]);

/**
 * `null` clears a field (no label / no minimum / no start / no end);
 * `undefined` leaves it. `active` is NOT here — it moves through the `toggle`
 * action, so one switch has one meaning in the audit log.
 */
const promoEditSchema = z
  .object({
    label: labelSchema.nullable().optional(),
    percent: percentSchema.optional(),
    minSubtotal: minSubtotalSchema.nullable().optional(),
    startsAt: promoDaySchema.nullable().optional(),
    expiresAt: promoDaySchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "No changes provided.",
  });

const promoPatchBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    id: promoIdSchema,
    patch: promoEditSchema,
  }),
  z.object({
    action: z.literal("toggle"),
    id: promoIdSchema,
    active: z.boolean(),
  }),
  z.object({ action: z.literal("release"), id: promoIdSchema }),
]);

const promoDeleteBodySchema = z.object({ id: promoIdSchema });

// ---- Shared preamble helpers (menu-route parity) ----

function tooMany(reset: number) {
  return NextResponse.json(
    { error: "Too many updates in a short time. Slow down a bit." },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds(reset)) } },
  );
}

async function parseJson(req: NextRequest): Promise<unknown | null> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

function badRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

function notFound() {
  return NextResponse.json({ error: "Promo code not found." }, { status: 404 });
}

/**
 * A window has to run forwards. Compared as INSTANTS, not as strings, because
 * instants are what get stored: `startsAt` is the START of its day and
 * `expiresAt` the END of its, so a one-day code (the same date twice) is valid
 * — exactly the shape a daily code takes.
 *
 * Only a pair submitted TOGETHER is checked. The dashboard form always sends
 * the whole window, and a half-edit that crosses the row's other end can only
 * produce a code that is never live — never a wrong total.
 */
function windowIsBackwards(
  startsAt: string | null | undefined,
  expiresAt: string | null | undefined,
): boolean {
  if (!startsAt || !expiresAt) return false;
  return (
    torontoStartOfDay(startsAt).getTime() >= torontoEndOfDay(expiresAt).getTime()
  );
}

const BACKWARDS_WINDOW =
  "The end date has to be on or after the start date.";

// ---- Audit rendering ----

function quoted(value: string | null): string {
  return value ? `"${value}"` : "(none)";
}

function money(value: number | null): string {
  return value === null ? "none" : `$${value.toFixed(2)}`;
}

function dayOrNone(value: Date | null): string {
  return value === null ? "none" : torontoDayLabel(value);
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  return (a === null ? null : a.getTime()) === (b === null ? null : b.getTime());
}

/** Only the fields that actually moved, rendered the way the owner reads them. */
function diffPromoFields(
  previous: PromoCode,
  updated: PromoCode,
): PromoFieldChange[] {
  const changes: PromoFieldChange[] = [];
  if (previous.label !== updated.label) {
    changes.push({
      label: "Label",
      from: quoted(previous.label),
      to: quoted(updated.label),
    });
  }
  if (previous.percent !== updated.percent) {
    changes.push({
      label: "Percent",
      from: `${previous.percent}%`,
      to: `${updated.percent}%`,
    });
  }
  if (previous.minSubtotal !== updated.minSubtotal) {
    changes.push({
      label: "Minimum order",
      from: money(previous.minSubtotal),
      to: money(updated.minSubtotal),
    });
  }
  if (!sameInstant(previous.startsAt, updated.startsAt)) {
    changes.push({
      label: "Starts",
      from: dayOrNone(previous.startsAt),
      to: dayOrNone(updated.startsAt),
    });
  }
  if (!sameInstant(previous.expiresAt, updated.expiresAt)) {
    changes.push({
      label: "Ends",
      from: dayOrNone(previous.expiresAt),
      to: dayOrNone(updated.expiresAt),
    });
  }
  if (previous.active !== updated.active) {
    changes.push({
      label: "Status",
      from: previous.active ? "On" : "Off",
      to: updated.active ? "On" : "Off",
    });
  }
  return changes;
}

/** `Percent 10% → 15%, Ends 2026-08-31 → 2026-09-30`. */
function summarizeChanges(changes: PromoFieldChange[]): string {
  return changes.map((c) => `${c.label} ${c.from} → ${c.to}`).join(", ");
}

/** `— 15% off, minimum $25.00, 2026-08-01 through 2026-08-31`. */
function describePromo(promo: PromoCode): string {
  const bits = [`${promo.percent}% off`];
  if (promo.minSubtotal !== null) bits.push(`minimum ${money(promo.minSubtotal)}`);
  if (promo.startsAt !== null && promo.expiresAt !== null) {
    bits.push(
      `${torontoDayLabel(promo.startsAt)} through ${torontoDayLabel(promo.expiresAt)}`,
    );
  } else if (promo.expiresAt !== null) {
    bits.push(`through ${torontoDayLabel(promo.expiresAt)}`);
  } else if (promo.startsAt !== null) {
    bits.push(`from ${torontoDayLabel(promo.startsAt)}`);
  }
  return bits.join(", ");
}

// ---- Handlers ----

/**
 * What a promo row is allowed to look like on the wire. `claimToken` is the
 * secret that can release someone else's claim; the dashboard never rendered it
 * (`toPromoRow` drops it on the way in), and since the S5 validator's NOTE it
 * does not leave the server at all. Every other field is untouched, so the
 * client's mapper sees exactly what it saw before.
 */
function withoutClaimToken(promo: PromoCode): Omit<PromoCode, "claimToken"> {
  // Named field by field rather than spread-minus-one so the compiler owns the
  // list: a new PromoCode column fails to typecheck here until someone decides
  // whether the browser may see it.
  return {
    id: promo.id,
    code: promo.code,
    label: promo.label,
    percent: promo.percent,
    kind: promo.kind,
    active: promo.active,
    minSubtotal: promo.minSubtotal,
    startsAt: promo.startsAt,
    expiresAt: promo.expiresAt,
    redeemedAt: promo.redeemedAt,
    redeemedByOrderCode: promo.redeemedByOrderCode,
    timesRedeemed: promo.timesRedeemed,
    lastRedeemedAt: promo.lastRedeemedAt,
    createdAt: promo.createdAt,
    updatedAt: promo.updatedAt,
  };
}

/** GET — every promo code for the dashboard table. */
export async function GET(req: NextRequest) {
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  const rl = await dashboardReadRateLimit.limit(await dashboardRateLimitKey(req));
  if (!rl.success) return tooMany(rl.reset);

  try {
    const promos = await listPromos();
    return NextResponse.json(
      { promos: promos.map(withoutClaimToken) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[/api/dashboard/promos GET]", error);
    return NextResponse.json(
      { error: "Failed to load promo codes." },
      { status: 500 },
    );
  }
}

/** POST — create a seasonal code the owner typed, or generate a one-time one. */
export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  const actor = await dashboardRateLimitKey(req);
  const rl = await dashboardWriteRateLimit.limit(actor);
  if (!rl.success) return tooMany(rl.reset);

  const parsed = promoCreateBodySchema.safeParse(await parseJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const body = parsed.data;
  if (
    body.mode === "create" &&
    windowIsBackwards(body.startsAt, body.expiresAt)
  ) {
    return badRequest(BACKWARDS_WINDOW);
  }

  try {
    if (body.mode === "generate") {
      const promo = await generateSingleUsePromo({
        percent: body.percent,
        label: body.label || undefined,
        expiresAt: body.expiresAt ? torontoEndOfDay(body.expiresAt) : undefined,
      });
      await appendPromoAudit({
        action: "generated",
        summary: `generated one-time code ${formatPromoCode(promo.code)} — ${describePromo(promo)}`,
        actor,
      });
      return NextResponse.json({ promo: withoutClaimToken(promo) }, { status: 201 });
    }

    // Canonical form is what gets STORED and what gets looked up — the unique
    // index is case-sensitive, so `august2026` and `AUGUST2026` would otherwise
    // become two rows and one of them invisible.
    const code = normalizePromoCode(body.code);
    if (code === null) {
      return badRequest(
        "A promo code can only use letters and numbers (up to 24 characters).",
      );
    }

    const promo = await createSeasonalPromo({
      code,
      label: body.label || undefined,
      percent: body.percent,
      minSubtotal: body.minSubtotal,
      startsAt: body.startsAt ? torontoStartOfDay(body.startsAt) : undefined,
      expiresAt: body.expiresAt ? torontoEndOfDay(body.expiresAt) : undefined,
    });
    await appendPromoAudit({
      action: "created",
      summary: `created ${promo.code} — ${describePromo(promo)}`,
      actor,
    });
    return NextResponse.json({ promo: withoutClaimToken(promo) }, { status: 201 });
  } catch (error) {
    if (error instanceof PromoCodeExistsError) {
      // The unique index caught a duplicate (P2002). Say so plainly instead of
      // failing with a 500 the owner can do nothing about.
      return NextResponse.json(
        {
          error: `A promo code called "${error.code}" already exists. Pick a different code.`,
        },
        { status: 409 },
      );
    }
    console.error("[/api/dashboard/promos POST]", error);
    return NextResponse.json(
      { error: "Failed to save the promo code." },
      { status: 500 },
    );
  }
}

/** PATCH — edit fields, flip a code on/off, or release a burned one-time code. */
export async function PATCH(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  const actor = await dashboardRateLimitKey(req);
  const rl = await dashboardWriteRateLimit.limit(actor);
  if (!rl.success) return tooMany(rl.reset);

  const parsed = promoPatchBodySchema.safeParse(await parseJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const body = parsed.data;
  if (
    body.action === "edit" &&
    windowIsBackwards(body.patch.startsAt, body.patch.expiresAt)
  ) {
    return badRequest(BACKWARDS_WINDOW);
  }

  try {
    if (body.action === "release") {
      const promo = await findPromoById(body.id);
      if (!promo) return notFound();

      const released = await releaseSingleUseById(body.id);
      const shown = formatPromoCode(promo.code);
      if (!released) {
        // `updateMany` matched nothing: this row is not a burned single-use
        // code. Someone released it already, a cancellation auto-released it,
        // or it is seasonal (seasonal codes never burn, so there is nothing to
        // give back). A release that did nothing is logged, not swallowed.
        await appendPromoAudit({
          action: "release_failed",
          summary: `could not release ${shown} — it isn't marked as used`,
          actor,
        });
        return NextResponse.json(
          {
            error:
              "That code isn't marked as used right now, so there's nothing to release.",
          },
          { status: 409 },
        );
      }

      await appendPromoAudit({
        action: "released",
        summary: promo.redeemedByOrderCode
          ? `released ${shown} for reuse (had been used on order ${promo.redeemedByOrderCode})`
          : `released ${shown} for reuse`,
        actor,
      });
      return NextResponse.json({ ok: true });
    }

    if (body.action === "toggle") {
      const result = await updatePromo(body.id, { active: body.active });
      if (!result) return notFound();
      // A switch flipped to where it already was leaves no log noise (the same
      // rule menuStore applies to a no-op save).
      if (result.previous.active !== result.updated.active) {
        await appendPromoAudit({
          action: "toggled",
          summary: `turned ${formatPromoCode(result.updated.code)} ${result.updated.active ? "on" : "off"}`,
          actor,
        });
      }
      return NextResponse.json({ promo: withoutClaimToken(result.updated) });
    }

    const { patch } = body;
    const result = await updatePromo(body.id, {
      label: patch.label,
      percent: patch.percent,
      minSubtotal: patch.minSubtotal,
      // THE WRITE BOUNDARY: days in, instants out. `null` clears the field.
      startsAt:
        patch.startsAt === undefined
          ? undefined
          : patch.startsAt === null
            ? null
            : torontoStartOfDay(patch.startsAt),
      expiresAt:
        patch.expiresAt === undefined
          ? undefined
          : patch.expiresAt === null
            ? null
            : torontoEndOfDay(patch.expiresAt),
    });
    if (!result) return notFound();

    const changes = diffPromoFields(result.previous, result.updated);
    if (changes.length > 0) {
      await appendPromoAudit({
        action: "edited",
        summary: `${formatPromoCode(result.updated.code)}: ${summarizeChanges(changes)}`,
        changes,
        actor,
      });
    }
    return NextResponse.json({ promo: withoutClaimToken(result.updated) });
  } catch (error) {
    console.error("[/api/dashboard/promos PATCH]", error);
    return NextResponse.json(
      { error: "Failed to save changes." },
      { status: 500 },
    );
  }
}

/** DELETE — remove a code for good. The UI confirms first. */
export async function DELETE(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const unauthorized = await requireDashboardApi();
  if (unauthorized) return unauthorized;

  const actor = await dashboardRateLimitKey(req);
  const rl = await dashboardWriteRateLimit.limit(actor);
  if (!rl.success) return tooMany(rl.reset);

  const parsed = promoDeleteBodySchema.safeParse(await parseJson(req));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  try {
    const removed = await deletePromo(parsed.data.id);
    if (!removed) return notFound();

    // Deleting a burned single-use code is allowed (the UI warns first), but
    // the log has to remember which order it had paid for — that row was the
    // only link between the order's discount and the code that granted it.
    const burned = removed.kind === "single_use" && removed.redeemedAt !== null;
    const shown = formatPromoCode(removed.code);
    await appendPromoAudit({
      action: "deleted",
      summary: burned
        ? `deleted ${shown} — it had already been used${removed.redeemedByOrderCode ? ` on order ${removed.redeemedByOrderCode}` : ""}`
        : `deleted ${shown}`,
      actor,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("[/api/dashboard/promos DELETE]", error);
    return NextResponse.json(
      { error: "Failed to delete the promo code." },
      { status: 500 },
    );
  }
}
