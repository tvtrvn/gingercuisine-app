import { Prisma, type PromoCode } from "@prisma/client";
import { prisma } from "./prisma";
import { generateSingleUseCode } from "./promo";

/**
 * PromoCode persistence. Owns this collection outright and never imports
 * `orderStore` — the order path calls in, not the other way round.
 *
 * Codes are read and written in canonical form ONLY (`normalizePromoCode`);
 * the Mongo unique index is case-sensitive, so a non-canonical write would
 * create a second, invisible row.
 *
 * Every single-use lifecycle write is conditional — a compare-and-set. Two
 * customers submitting the same code in the same instant both pass a
 * read-then-write check, so the condition has to travel WITH the write
 * (plan §"Claim protocol"). The claim itself uses a native command (see
 * `claimSingleUse`); the release/stamp writes stay on the query builder
 * because their guards are keyed on a unique nonce, where a torn read has
 * no blast radius (re-running them is a no-op).
 */

const SINGLE_USE = "single_use";
const SEASONAL = "seasonal";

/** Thrown when a create loses to the `code` unique index (P2002). */
export class PromoCodeExistsError extends Error {
  constructor(public readonly code: string) {
    super(`A promo code "${code}" already exists`);
    this.name = "PromoCodeExistsError";
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

// True once THIS server instance has seen the unique index on `code`. Only
// success is remembered: a missing index is looked for again on every create,
// so running `prisma db push` heals a live instance without a redeploy.
let codeIndexSeen = false;

/**
 * Refuse to create a code unless the database enforces one row per code.
 *
 * The index only exists after a manual `prisma db push` (the build never
 * creates it). Without it the P2002 guards below never fire: a double create
 * makes two rows for one code, and switching one of them off no longer
 * switches the code off. Both create paths call this first, so a duplicate
 * can never be born; a read-only `listIndexes`, so it cannot fight `db push`.
 * A missing collection makes the command itself throw — also a refusal.
 */
export async function assertCodeIndex(): Promise<void> {
  if (codeIndexSeen) return;
  const reply = (await prisma.$runCommandRaw({
    listIndexes: "PromoCode",
  })) as {
    cursor?: {
      firstBatch?: Array<{ key?: Record<string, unknown>; unique?: boolean }>;
    };
  };
  const found = (reply.cursor?.firstBatch ?? []).some(
    (index) =>
      index.unique === true &&
      Object.keys(index.key ?? {}).length === 1 &&
      index.key?.code === 1,
  );
  if (!found) {
    throw new Error(
      "PromoCode has no unique index on `code` — run `prisma db push` on this database before creating promo codes.",
    );
  }
  codeIndexSeen = true;
}

/** Exact-match lookup on the canonical code. Never a regex/scan. */
export async function findPromoByCode(
  canonicalCode: string,
): Promise<PromoCode | null> {
  return prisma.promoCode.findUnique({ where: { code: canonicalCode } });
}

export interface CreateSeasonalPromoInput {
  /** Canonical form — caller normalizes and rejects null before getting here. */
  code: string;
  label?: string;
  percent: number;
  minSubtotal?: number;
  /** UTC instants. Toronto end-of-day conversion happens at the write boundary. */
  startsAt?: Date;
  expiresAt?: Date;
}

export async function createSeasonalPromo(
  input: CreateSeasonalPromoInput,
): Promise<PromoCode> {
  await assertCodeIndex();
  try {
    return await prisma.promoCode.create({
      data: {
        code: input.code,
        label: input.label ?? null,
        percent: input.percent,
        kind: SEASONAL,
        minSubtotal: input.minSubtotal ?? null,
        startsAt: input.startsAt ?? null,
        expiresAt: input.expiresAt ?? null,
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new PromoCodeExistsError(input.code);
    throw error;
  }
}

export interface GenerateSingleUsePromoInput {
  percent: number;
  label?: string;
  expiresAt?: Date;
}

/**
 * Mint one single-use code. 40 bits makes a collision vanishingly unlikely,
 * but the unique index is the authority: a P2002 is retried with a fresh code
 * (same 3-attempt shape as the orderCode loop in `POST /api/order`).
 */
export async function generateSingleUsePromo(
  input: GenerateSingleUsePromoInput,
): Promise<PromoCode> {
  await assertCodeIndex();
  let lastDup: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await prisma.promoCode.create({
        data: {
          code: generateSingleUseCode(),
          label: input.label ?? null,
          percent: input.percent,
          kind: SINGLE_USE,
          expiresAt: input.expiresAt ?? null,
        },
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        lastDup = error;
        continue;
      }
      throw error;
    }
  }
  console.error("[promoStore] generated code collided 3 times:", lastDup);
  throw new Error("Could not generate a unique promo code.");
}

export type ClaimResult = "claimed" | "lost";

/**
 * Burn a single-use code, atomically. The filter carries only what MUST be
 * decided at the instant of the write — the code exists, is single-use, is
 * switched on, is inside its window, and has not been burned. `minSubtotal`
 * and the percent echo are checked BEFORE this call via `isPromoRedeemable`;
 * they depend on the cart, not on the row's race state.
 *
 * "claimed" is the win. "lost" means someone else got there first (or the
 * code is dead) — the caller must NOT discount the order.
 *
 * `timesRedeemed` / `lastRedeemedAt` are bumped in the same write: a second
 * update could land after a concurrent release and leave a false count.
 *
 * NATIVE COMMAND, not the Prisma query builder: Prisma 6 compiles a Mongo
 * conditional `updateMany` into aggregate($match) → updateMany(_id IN …) —
 * a read-then-write with a real (if narrow) tear window between two
 * concurrent claimants. `$runCommandRaw` ships filter and mutation as ONE
 * server-side update command, which MongoDB applies atomically per matched
 * document. Native `null` also matches a MISSING key (unlike the query
 * builder, where `field: null` needs an `isSet: false` leg because a create
 * that omits an optional field never writes the key — that trap still
 * applies to every Prisma-form filter below and in S4/S5). `updatedAt` is
 * set manually because raw writes bypass @updatedAt.
 */
export async function claimSingleUse(
  canonicalCode: string,
  claimToken: string,
  now: Date,
): Promise<ClaimResult> {
  const at = { $date: now.toISOString() };
  const res = await prisma.$runCommandRaw({
    update: "PromoCode",
    updates: [
      {
        q: {
          code: canonicalCode,
          kind: SINGLE_USE,
          active: true,
          redeemedAt: null,
          $and: [
            { $or: [{ startsAt: null }, { startsAt: { $lte: at } }] },
            { $or: [{ expiresAt: null }, { expiresAt: { $gte: at } }] },
          ],
        },
        u: {
          $set: {
            redeemedAt: at,
            claimToken,
            lastRedeemedAt: at,
            updatedAt: at,
          },
          $inc: { timesRedeemed: 1 },
        },
        // multi keeps duplicate rows visible: with the unique index in place
        // n can only be 0 or 1, so n > 1 is the missing-index signature.
        multi: true,
      },
    ],
  });

  const raw = res as { n?: unknown; writeErrors?: unknown };
  if (Array.isArray(raw.writeErrors) && raw.writeErrors.length > 0) {
    throw new Error(
      `[promoStore] claim write failed: ${JSON.stringify(raw.writeErrors)}`,
    );
  }
  const matched = typeof raw.n === "number" ? raw.n : 0;

  if (matched === 0) return "lost";
  if (matched > 1) {
    // Two rows share one code: the @unique index is missing (a `prisma db
    // push` that never ran against this database). The customer still gets
    // their order; the duplicate is an operational emergency, not a 400.
    console.error(
      `[promoStore] claim on "${canonicalCode}" matched ${matched} rows — the PromoCode.code unique index is MISSING on this database`,
    );
  }
  return "claimed";
}

/**
 * Undo a claim after a post-claim failure. Keyed on the nonce the claim wrote,
 * so it can only ever unburn the row THIS request burned. Idempotent by
 * construction: the second call matches nothing (`redeemedAt` is already
 * null) and reports false.
 *
 * `timesRedeemed` is deliberately NOT decremented — it is a gross counter
 * ("times used"), and a decrement racing a fresh claim would under-count.
 */
export async function releaseSingleUseByClaimToken(
  claimToken: string,
): Promise<boolean> {
  const res = await prisma.promoCode.updateMany({
    where: { claimToken, redeemedAt: { not: null } },
    data: { redeemedAt: null, claimToken: null, redeemedByOrderCode: null },
  });
  return res.count > 0;
}

/**
 * Same release, keyed on the order that burned the code — the staff-cancel
 * path, where the claim nonce is long gone.
 */
export async function releaseSingleUseByOrderCode(
  orderCode: string,
): Promise<boolean> {
  const res = await prisma.promoCode.updateMany({
    where: { redeemedByOrderCode: orderCode, redeemedAt: { not: null } },
    data: { redeemedAt: null, claimToken: null, redeemedByOrderCode: null },
  });
  return res.count > 0;
}

/**
 * Link the burned code to the order it paid for. Best-effort and post-create:
 * the orderCode does not exist yet when the claim runs, and losing this stamp
 * costs only the cancel-release path (the staff release button recovers it).
 */
export async function stampRedeemedOrderCode(
  claimToken: string,
  orderCode: string,
): Promise<boolean> {
  const res = await prisma.promoCode.updateMany({
    where: { claimToken },
    data: { redeemedByOrderCode: orderCode },
  });
  return res.count > 0;
}

/**
 * Seasonal codes never burn, so there is nothing to claim — usage is counted
 * AFTER the order exists. The increment is a server-side `$inc`, so parallel
 * orders on one code cannot lose a count.
 */
export async function recordSeasonalRedemption(
  canonicalCode: string,
  now: Date,
): Promise<void> {
  await prisma.promoCode.updateMany({
    where: { code: canonicalCode, kind: SEASONAL },
    data: { timesRedeemed: { increment: 1 }, lastRedeemedAt: now },
  });
}

// ---- Owner dashboard (see app/api/dashboard/promos) ----
//
// The customer-facing path above never calls anything below this line: the
// dashboard reads and edits rows, the order path claims them.

/** Thrown when `update` / `delete` addresses a row that is no longer there. */
function isNotFound(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  );
}

/** Every code, newest first — the order the dashboard table renders. */
export async function listPromos(): Promise<PromoCode[]> {
  return prisma.promoCode.findMany({ orderBy: { createdAt: "desc" } });
}

/**
 * The fields the owner is allowed to change. `code` and `kind` are absent on
 * purpose and can never be edited:
 *   - `code` is the unique index and is stamped onto every order that used it,
 *     so renaming one would orphan its history.
 *   - `kind` decides whether a code burns. Flipping a spent `single_use` row to
 *     `seasonal` would resurrect it as an unlimited discount — `isPromoRedeemable`
 *     only checks `redeemedAt` for single-use codes (S3 note), so nothing
 *     downstream would catch it.
 *
 * `null` means "clear it" (no label / no minimum / no start / no end);
 * `undefined` means "leave it alone".
 */
export interface UpdatePromoPatch {
  label?: string | null;
  percent?: number;
  minSubtotal?: number | null;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  active?: boolean;
}

/**
 * Apply an owner edit. Returns the row as it was AND as it now is, so the
 * caller can log a real old→new audit entry (same shape as menuStore's
 * `updateCustomItem`); `null` means there is no such row.
 *
 * Read-then-write, deliberately: this is the single-owner dashboard, where the
 * lack of an atomic update is the same accepted tradeoff `menuStore` documents.
 * Nothing on the customer path takes this route — the claim, which DOES race,
 * is a native compare-and-set (see `claimSingleUse`).
 */
export async function updatePromo(
  id: string,
  patch: UpdatePromoPatch,
): Promise<{ previous: PromoCode; updated: PromoCode } | null> {
  if (patch.percent !== undefined && !isPercentInRange(patch.percent)) {
    // Belt to the route's Zod braces: a stored percent outside 1..100 would be
    // clamped at compute time, silently charging a total nobody chose.
    throw new RangeError(
      `promo percent must be an integer 1..100, got ${patch.percent}`,
    );
  }

  const previous = await prisma.promoCode.findUnique({ where: { id } });
  if (!previous) return null;

  // Built key by key, NEVER by spreading `patch`: a body that arrived with an
  // extra `code` or `kind` on it must not be able to smuggle either into the
  // write, whatever a future caller passes.
  const data: Prisma.PromoCodeUpdateInput = {};
  if (patch.label !== undefined) data.label = patch.label;
  if (patch.percent !== undefined) data.percent = patch.percent;
  if (patch.minSubtotal !== undefined) data.minSubtotal = patch.minSubtotal;
  if (patch.startsAt !== undefined) data.startsAt = patch.startsAt;
  if (patch.expiresAt !== undefined) data.expiresAt = patch.expiresAt;
  if (patch.active !== undefined) data.active = patch.active;

  try {
    const updated = await prisma.promoCode.update({ where: { id }, data });
    return { previous, updated };
  } catch (error) {
    // Deleted from another tab between the read and the write.
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** 1..100, integer. The one percent rule this store enforces itself. */
function isPercentInRange(percent: number): boolean {
  return Number.isInteger(percent) && percent >= 1 && percent <= 100;
}

/**
 * Remove a code. Returns the deleted row (so the audit entry can name it, and
 * say which order a burned single-use code had paid for) or `null` if it was
 * already gone.
 */
export async function deletePromo(id: string): Promise<PromoCode | null> {
  try {
    return await prisma.promoCode.delete({ where: { id } });
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** Look one row up by id — the dashboard addresses rows by id, not by code. */
export async function findPromoById(id: string): Promise<PromoCode | null> {
  return prisma.promoCode.findUnique({ where: { id } });
}

/**
 * The staff release button: hand a burned single-use code back to the customer
 * ("we never made that order"). Same conditional-clear shape as the two
 * releases above, keyed on the row the owner is looking at.
 *
 * `redeemedAt: { not: null }` is the guard, and it needs no `isSet` leg: the
 * trap this collection carries is that Prisma's `field: null` means "the key
 * exists AND holds null", so it MISSES rows whose optional key was never
 * written. `not: null` is the complement of that — "the key exists and is not
 * null" — which is exactly the state a claim leaves behind ($set writes
 * `redeemedAt`). A never-claimed row, key absent or null, correctly fails to
 * match and there is nothing to release.
 *
 * Returns whether anything was actually released: `updateMany` reports how many
 * rows the filter MATCHED, so `count === 0` means "not a burned single-use
 * code" — already released, cancelled (the order path auto-releases), or
 * seasonal. The caller must treat that as a failed release and log it.
 */
export async function releaseSingleUseById(id: string): Promise<boolean> {
  const res = await prisma.promoCode.updateMany({
    where: { id, kind: SINGLE_USE, redeemedAt: { not: null } },
    data: { redeemedAt: null, claimToken: null, redeemedByOrderCode: null },
  });
  return res.count > 0;
}
