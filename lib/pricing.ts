import { TAX_RATE } from "./config";
import type {
  AddonOption,
  CartItem,
  MenuItem,
  OrderTotals,
  SizeOption,
} from "./types";

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PricingError";
  }
}

// Value in whole cents, with binary float noise collapsed. Both money rounders
// go through this so they can never disagree: without it `Math.ceil` over-rounds
// a value that is already a whole cent (30 * 0.13 -> 390.00000000000006 -> 3.91)
// and `Math.round` loses a half cent that should round up (1.005 -> 100.4999… -> 1.00).
function cents(n: number): number {
  return Number((n * 100).toFixed(6));
}

function round2(n: number): number {
  return Math.round(cents(n)) / 100;
}

// Round up to the next whole cent. Used for tax so a fractional cent
// (e.g. 18.95 * 0.13 = 2.4635) never rounds *down* and leaves the total short,
// and for the promo discount so a fractional cent always favours the customer
// (owner ruling: 15% of $8.15 = $1.23, not $1.22).
//
// Exported for `lib/promoCart.ts`, which needs the SAME rounder for the
// "add $X.XX more to use this code" shortfall: a plain subtraction inherits the
// float noise this collapse exists to kill (25 − 18.95 = 6.050000000000001),
// and rounding a shortfall DOWN would quote a top-up that still misses the
// minimum. Adding the keyword changes no behaviour — every existing caller is
// inside this module.
export function ceil2(n: number): number {
  return Math.ceil(cents(n)) / 100;
}

/**
 * Compute the unit price for a single configured menu line.
 * Pure function — same inputs always produce the same output.
 * This is the single source of truth: display path, cart reducer, and
 * server-side `priceCart` all delegate here so the customer never sees a
 * price that disagrees with the server total.
 */
export function computeUnitPrice(
  menuItem: MenuItem,
  selectedSize?: SizeOption,
  selectedAddons?: AddonOption[],
  selectedFlavor?: AddonOption,
): number {
  // The dish's default base is already priced into menuItem.price; only an
  // explicit switch to a *different* base adds its delta. This prevents the
  // listed price of a premium-default dish (e.g. Chicken & Shrimp Pad Thai,
  // 18.95 on Pad Thai) from being double-charged the base's $1.
  //
  // INTENTIONAL business rule (owner-confirmed — do NOT "simplify" to
  // priceDelta - defaultDelta): for a premium-default dish the default base
  // and any cheaper base both bill at the listed price (no downgrade refund),
  // while switching to a *different* premium base (e.g. Pad Thai -> Udon)
  // still adds +$1. Locked by lib/pricing.test.ts and data/menu.test.ts.
  const sizeDelta =
    selectedSize && selectedSize.id !== menuItem.defaultSizeId
      ? selectedSize.priceDelta
      : 0;
  const addonsTotal = (selectedAddons ?? []).reduce(
    (sum, a) => sum + a.price,
    0,
  );
  const flavorPrice = selectedFlavor?.price ?? 0;
  return round2(menuItem.price + sizeDelta + addonsTotal + flavorPrice);
}

/**
 * Compute subtotal / discount / tax / total from a list of already-priced cart
 * lines. Pure function — does not look up menu data. Caller is responsible for
 * having computed `unitPrice` via `computeUnitPrice` first.
 *
 * The discount is applied BEFORE tax, so HST is charged on the reduced base
 * (owner ruling). `discount` is always present — 0 when there is no promo — so
 * every money surface can reconcile subtotal − discount + tax = total.
 */
export function computeCartTotals(
  items: ReadonlyArray<{ unitPrice: number; quantity: number }>,
  taxRate: number,
  discountPercent?: number,
): OrderTotals {
  const subtotal = round2(
    items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0),
  );
  // Clamped here as well as at the dashboard write boundary: the percent comes
  // from an owner-editable row and travels through the client, so this is the
  // last gate before it touches money. Truncated toward zero so a malformed
  // fractional percent can never grant more than the integer it claims, and
  // any non-finite value (NaN/±Infinity — zod .number() admits NaN) means no
  // discount rather than NaN money or an accidental 100%.
  const safePercent = Number.isFinite(discountPercent) ? discountPercent! : 0;
  const percent = Math.min(100, Math.max(0, Math.trunc(safePercent)));
  const discount = ceil2((subtotal * percent) / 100);
  const discountedSubtotal = round2(subtotal - discount);
  const tax = ceil2(discountedSubtotal * taxRate);
  const total = round2(discountedSubtotal + tax);
  return { subtotal, discount, tax, total };
}

/**
 * A minimal description of what the customer selected for a single line item.
 * We intentionally do NOT accept any `price`, `unitPrice`, or `basePrice`
 * fields from the client — those are recomputed here from the trusted menu.
 */
export interface CartSelectionInput {
  menuItemId: string;
  quantity: number;
  notes?: string;
  selectedSizeId?: string;
  selectedAddonIds?: string[];
  selectedFlavorId?: string;
}

// `PricedCartItem` is just a `CartItem` re-built by the server from trusted
// menu data. We keep the alias purely for readability at call sites.
export type PricedCartItem = CartItem;

export interface PricedOrder {
  items: PricedCartItem[];
  /** PRE-discount sum of the lines — what `minSubtotal` is checked against. */
  subtotal: number;
  /** Always present; 0 when no promo applies. */
  discount: number;
  tax: number;
  total: number;
}

/**
 * Recompute the cart server-side from trusted menu data.
 * `menu` is the merged catalog (base ⊕ owner overrides ⊕ custom items) from
 * `getMenuItems()` — injected so this stays pure and unit-testable.
 * Throws `PricingError` if any referenced menu item / size / addon / flavor
 * doesn't exist, or is sold out / unavailable for the chosen item. This is the
 * authoritative sold-out gate: the client UI hiding is cosmetic.
 *
 * `discountPercent` goes straight to `computeCartTotals` — this function does
 * no promo math of its own, and the returned `subtotal` stays PRE-discount.
 */
export function priceCart(
  selections: CartSelectionInput[],
  menu: MenuItem[],
  discountPercent?: number,
): PricedOrder {
  if (selections.length === 0) {
    throw new PricingError("Cart is empty.");
  }

  const menuById = new Map<string, MenuItem>(menu.map((m) => [m.id, m]));

  const items: PricedCartItem[] = selections.map((sel, idx) => {
    const menuItem = menuById.get(sel.menuItemId);
    if (!menuItem) {
      throw new PricingError(
        `Unknown menu item: "${sel.menuItemId}" (line ${idx + 1}).`,
      );
    }
    if (menuItem.available === false) {
      throw new PricingError(`${menuItem.name} is sold out.`);
    }

    let size: SizeOption | undefined;
    if (menuItem.availableSizes && menuItem.availableSizes.length > 0) {
      const sizeId =
        sel.selectedSizeId ??
        menuItem.defaultSizeId ??
        menuItem.availableSizes[0]?.id;
      size = menuItem.availableSizes.find((s) => s.id === sizeId);
      if (!size) {
        throw new PricingError(
          `Invalid size "${sel.selectedSizeId}" for ${menuItem.name}.`,
        );
      }
      if (size.soldOut) {
        throw new PricingError(
          `The "${size.label}" size for ${menuItem.name} is sold out.`,
        );
      }
    } else if (sel.selectedSizeId) {
      throw new PricingError(
        `${menuItem.name} does not have size options.`,
      );
    }

    let addons: AddonOption[] = [];
    if (sel.selectedAddonIds && sel.selectedAddonIds.length > 0) {
      const available = menuItem.availableAddons ?? [];
      addons = sel.selectedAddonIds.map((id) => {
        const match = available.find((a) => a.id === id);
        if (!match) {
          throw new PricingError(
            `Invalid add-on "${id}" for ${menuItem.name}.`,
          );
        }
        if (match.soldOut) {
          throw new PricingError(
            `The add-on "${match.name}" for ${menuItem.name} is sold out.`,
          );
        }
        return match;
      });
    }

    let flavor: AddonOption | undefined;
    if (sel.selectedFlavorId) {
      const available = menuItem.availableFlavors ?? [];
      flavor = available.find((f) => f.id === sel.selectedFlavorId);
      if (!flavor) {
        throw new PricingError(
          `Invalid flavor "${sel.selectedFlavorId}" for ${menuItem.name}.`,
        );
      }
      if (flavor.soldOut) {
        throw new PricingError(
          `The "${flavor.name}" flavor for ${menuItem.name} is sold out.`,
        );
      }
    }

    const unitPrice = computeUnitPrice(menuItem, size, addons, flavor);

    const priced: PricedCartItem = {
      id: `${menuItem.id}-${idx}`,
      menuItemId: menuItem.id,
      name: menuItem.name,
      basePrice: menuItem.price,
      price: unitPrice,
      unitPrice,
      quantity: sel.quantity,
      notes: sel.notes?.trim() ? sel.notes.trim() : undefined,
      selectedAddons: addons.length > 0 ? addons : undefined,
      selectedSize: size,
      selectedFlavor: flavor,
    };
    return priced;
  });

  return { items, ...computeCartTotals(items, TAX_RATE, discountPercent) };
}
