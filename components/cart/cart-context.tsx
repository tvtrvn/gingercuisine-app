"use client";

import { computeCartTotals, computeUnitPrice } from "@/lib/pricing";
import { TAX_RATE } from "@/lib/config";
import {
  interpretPromoCheck,
  normalizeCartPromoCode,
  PROMO_CHECK_NETWORK_FAILURE,
  promoRemovedNotice,
  promoStateForSubtotal,
  sanitizeStoredPromo,
  type AppliedPromo,
  type PromoCheckOutcome,
} from "@/lib/promoCart";
import type { AddonOption, CartItem, MenuItem, SizeOption } from "@/lib/types";
import {
    createContext,
    ReactNode,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";

/**
 * sessionStorage (NOT localStorage) by design: a reload should keep the cart,
 * but closing the tab / switching devices must NOT resurrect a stale "zombie"
 * cart — pricing and availability can change between sessions. Bumped suffix
 * (_v1) lets us invalidate old shapes on future schema changes.
 */
const CART_STORAGE_KEY = "gc_cart_v1";

/**
 * The applied promo rides in its OWN key rather than inside a re-versioned cart
 * blob. Folding it into `gc_cart_v1` would have meant `gc_cart_v2` and a
 * different stored shape, which throws away the cart of every customer who is
 * mid-session when the deploy lands — a real cost on a live storefront, paid to
 * buy nothing. Two keys with the same lifetime are cheaper: an old cart loads
 * untouched beside a promo key that did not exist yet, and a stale promo key on
 * its own is harmless because it is re-checked against the server at load.
 */
const PROMO_STORAGE_KEY = "gc_cart_promo_v1";

/**
 * One POST to the read-only check endpoint. Never throws: a network failure is
 * reported as `PROMO_CHECK_NETWORK_FAILURE`, which `interpretPromoCheck` routes
 * into the same degraded branch as a 5xx — a promo-check outage must never be
 * able to block checkout (plan §Client).
 */
async function postPromoCheck(
  code: string,
  subtotal: number,
): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetch("/api/order/promo-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, subtotal }),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // A body we cannot parse is not a verdict; the status still decides.
    }
    return { status: res.status, body };
  } catch {
    return { status: PROMO_CHECK_NETWORK_FAILURE, body: null };
  }
}

/**
 * Defensively coerce a parsed sessionStorage blob back into CartItems. Anything
 * we can't trust (wrong shape, non-array, hostile quantity) is dropped rather
 * than trusted — the server re-prices every line on submit, but the client must
 * not render garbage. Returns [] for any non-array input.
 */
function sanitizeStoredCart(raw: unknown): CartItem[] {
  if (!Array.isArray(raw)) return [];
  const clean: CartItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (
      typeof e.id !== "string" ||
      typeof e.menuItemId !== "string" ||
      typeof e.name !== "string" ||
      typeof e.quantity !== "number" ||
      !Number.isFinite(e.quantity) ||
      typeof e.unitPrice !== "number" ||
      !Number.isFinite(e.unitPrice)
    ) {
      continue;
    }
    const quantity = Math.min(99, Math.max(1, Math.floor(e.quantity)));
    // Preserve the rest of the line as-is; the fields above are the ones the
    // UI and the order payload actually depend on.
    clean.push({ ...(entry as CartItem), quantity });
  }
  return clean;
}

interface CartContextValue {
  items: CartItem[];
  addItem: (
    menuItem: MenuItem,
    options?: {
      selectedAddons?: AddonOption[];
      selectedSize?: SizeOption;
      selectedFlavor?: AddonOption;
      notes?: string;
    },
  ) => void;
  updateItemQuantity: (id: string, quantity: number) => void;
  updateItemNotes: (id: string, notes: string) => void;
  removeItem: (id: string) => void;
  duplicateItem: (id: string) => void;
  clearCart: () => void;
  subtotal: number;
  /** Always present; 0 when no promo applies, so every surface reconciles. */
  discount: number;
  tax: number;
  total: number;
  /** The code the cart is carrying, or null. */
  appliedPromo: AppliedPromo | null;
  /**
   * How much more the cart needs before the applied code works, or null when
   * it works (or when there is no code). Derived locally on every cart change
   * from the cached `minSubtotal` — a quantity tap never costs a request.
   */
  promoIneligibleShortBy: number | null;
  /**
   * Check a typed code and attach it if it is good. Resolves with the outcome
   * so the caller can render the matching sentence; the state transition has
   * already happened by then.
   */
  applyPromo: (rawCode: string) => Promise<PromoCheckOutcome>;
  removePromo: () => void;
  /**
   * Re-present at the percent AND current minimum the order POST just
   * reported (PROMO_CHANGED) — adopting only the percent would leave the
   * local gate on a stale cached minimum.
   */
  updatePromoPercent: (percent: number, minSubtotal: number | null) => void;
  /** Load-time removal notice — never a silently changed total. */
  promoNotice: string | null;
  dismissPromoNotice: () => void;
  /** Effective tax rate — supplied by the server layout so the display total
   *  always matches what the server will charge. */
  taxRate: number;
  itemCount: number;
  lastAddedMessage: string | null;
  /** Mobile /order full checkout sheet (controlled by FloatingCart + Order page) */
  checkoutSheetOpen: boolean;
  setCheckoutSheetOpen: (open: boolean) => void;
}

const CartContext = createContext<CartContextValue | undefined>(undefined);

export function CartProvider({
  children,
  // TAX_RATE reads process.env.TAX_RATE, which is NOT inlined into client
  // bundles — a server component must pass the real value down or the cart
  // silently falls back to the default while the server charges the env rate.
  taxRate = TAX_RATE,
}: {
  children: ReactNode;
  taxRate?: number;
}) {
  const [items, setItems] = useState<CartItem[]>([]);
  const [appliedPromo, setAppliedPromo] = useState<AppliedPromo | null>(null);
  const [promoNotice, setPromoNotice] = useState<string | null>(null);
  const [lastAddedMessage, setLastAddedMessage] = useState<string | null>(null);
  const [checkoutSheetOpen, setCheckoutSheetOpen] = useState(false);
  const clearMessageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Gates the persist effect: don't write the empty initial state to storage
  // before the mount-time hydrate has had a chance to read it back.
  const hydratedRef = useRef(false);
  // One load-time re-check per page load. Armed by the provider's own effect
  // the moment hydration completes (promo or not), so a LATER manual apply can
  // never masquerade as a "load" revalidation and double-spend the rate limit.
  const revalidateStartedRef = useRef(false);
  // Hydration completion as STATE so the revalidation effect can observe it —
  // a ref flip re-runs nothing.
  const [promoHydrated, setPromoHydrated] = useState(false);
  // Every user promo action (apply/remove) bumps this; an in-flight check that
  // finishes after a newer action must NOT commit its outcome over it.
  const promoActionSeqRef = useRef(0);

  // Hydrate from sessionStorage AFTER mount (not in the useState initializer)
  // so server and first client render both start empty — no hydration mismatch.
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(CART_STORAGE_KEY);
      if (stored) {
        const restored = sanitizeStoredCart(JSON.parse(stored));
        // Intentional post-mount setState: hydrating in the useState initializer
        // would diverge from the empty server render and cause a mismatch.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        if (restored.length > 0) setItems(restored);
      }
    } catch {
      // Corrupt/unparseable blob: clear it so it can't wedge every future load.
      try {
        sessionStorage.removeItem(CART_STORAGE_KEY);
      } catch {
        // sessionStorage unavailable (private mode / disabled) — nothing to do.
      }
    }
    // Same read-and-sanitize shape for the promo, in the same effect so the two
    // halves of one checkout state land in a single commit.
    try {
      const stored = sessionStorage.getItem(PROMO_STORAGE_KEY);
      if (stored) {
        const restored = sanitizeStoredPromo(JSON.parse(stored));
        // Post-mount for the same reason as the cart above: the server render
        // knows nothing about sessionStorage. (No lint suppression needed here
        // — `react-hooks/set-state-in-effect` does not fire on this one, and an
        // unused directive is itself a lint warning.)
        if (restored) setAppliedPromo(restored);
      }
    } catch {
      try {
        sessionStorage.removeItem(PROMO_STORAGE_KEY);
      } catch {
        // sessionStorage unavailable — the cart just loads at full price.
      }
    }
    hydratedRef.current = true;
    // Post-mount setState, same justification as the cart hydrate above: the
    // revalidation effect below must run only once storage is read. (The rule
    // does not fire on this call — no directive needed.)
    setPromoHydrated(true);
  }, []);

  // Persist on every cart change once hydration has run.
  useEffect(() => {
    if (!hydratedRef.current) return;
    try {
      if (items.length === 0) {
        sessionStorage.removeItem(CART_STORAGE_KEY);
      } else {
        sessionStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
      }
    } catch {
      // Storage unavailable or quota exceeded — cart still works in-memory.
    }
  }, [items]);

  // Same treatment for the promo, so a reload keeps the discount the customer
  // already applied instead of making them type it again.
  useEffect(() => {
    if (!hydratedRef.current) return;
    try {
      if (appliedPromo === null) {
        sessionStorage.removeItem(PROMO_STORAGE_KEY);
      } else {
        sessionStorage.setItem(PROMO_STORAGE_KEY, JSON.stringify(appliedPromo));
      }
    } catch {
      // Storage unavailable — the promo still works for this page view.
    }
  }, [appliedPromo]);

  const addItem = useCallback(
    (
      menuItem: MenuItem,
      options?: {
        selectedAddons?: AddonOption[];
        selectedSize?: SizeOption;
        selectedFlavor?: AddonOption;
        notes?: string;
      },
    ) => {
      const notesValue = (options?.notes ?? "").trim();
      const availableSizes = menuItem.availableSizes ?? [];
      const fallbackSize =
        options?.selectedSize ||
        availableSizes.find((size) => size.id === menuItem.defaultSizeId) ||
        availableSizes[0];
      const selectedAddons = options?.selectedAddons ?? [];
      const selectedFlavor = options?.selectedFlavor;
      const unitPrice = computeUnitPrice(
        menuItem,
        fallbackSize,
        selectedAddons,
        selectedFlavor,
      );
      const lineSignature = JSON.stringify({
        menuItemId: menuItem.id,
        sizeId: fallbackSize?.id ?? null,
        addonIds: selectedAddons.map((addon) => addon.id).sort(),
        flavorId: selectedFlavor?.id ?? null,
        notes: notesValue,
      });

      setItems((prev) => {
        const existing = prev.find((item) => {
          const itemSignature = JSON.stringify({
            menuItemId: item.menuItemId,
            sizeId: item.selectedSize?.id ?? null,
            addonIds: (item.selectedAddons ?? [])
              .map((addon) => addon.id)
              .sort(),
            flavorId: item.selectedFlavor?.id ?? null,
            notes: (item.notes ?? "").trim(),
          });
          return itemSignature === lineSignature;
        });
        if (existing) {
          return prev.map((item) =>
            item.id === existing.id
              ? { ...item, quantity: item.quantity + 1 }
              : item,
          );
        }

        const newItem: CartItem = {
          id: `${menuItem.id}-${Date.now()}`,
          menuItemId: menuItem.id,
          name: menuItem.name,
          basePrice: menuItem.price,
          price: unitPrice,
          unitPrice,
          quantity: 1,
          notes: notesValue || undefined,
          selectedAddons,
          selectedSize: fallbackSize,
          selectedFlavor,
        };
        return [...prev, newItem];
      });

      const selectedSizeText = fallbackSize ? ` (${fallbackSize.label})` : "";
      const flavorText = selectedFlavor ? ` – ${selectedFlavor.name}` : "";
      setLastAddedMessage(`${menuItem.name}${flavorText}${selectedSizeText} added to cart`);
      if (clearMessageTimerRef.current) {
        clearTimeout(clearMessageTimerRef.current);
      }
      clearMessageTimerRef.current = setTimeout(() => {
        setLastAddedMessage(null);
      }, 2000);
    },
    [],
  );

  const updateItemQuantity = useCallback((id: string, quantity: number) => {
    setItems((prev) =>
      prev
        .map((item) =>
          item.id === id
            ? { ...item, quantity: Math.min(99, Math.max(1, quantity)) }
            : item,
        )
        .filter((item) => item.quantity > 0),
    );
  }, []);

  const updateItemNotes = useCallback((id: string, notes: string) => {
    setItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, notes } : item)),
    );
  }, []);

  const removeItem = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  /**
   * Splits qty or duplicates a merged line so the copy can carry different notes
   * (subtracts one from source, inserts a second line qty 1 with empty notes).
   */
  const duplicateItem = useCallback((id: string) => {
    setItems((prev) => {
      const src = prev.find((i) => i.id === id);
      if (!src) return prev;
      const newLine: CartItem = {
        ...src,
        id: `${src.menuItemId}-${Date.now()}`,
        quantity: 1,
        notes: undefined,
      };
      const updated = prev.map((i) =>
        i.id === id
          ? { ...i, quantity: Math.max(1, i.quantity - 1) }
          : i,
      );
      return [...updated, newLine];
    });
  }, []);

  const clearCart = useCallback(() => {
    setItems([]);
    // An order was placed (or the cart was abandoned): the code goes with it.
    // Leaving it behind would re-apply a burned single-use code to the next one.
    setAppliedPromo(null);
    setPromoNotice(null);
  }, []);

  // Priced WITHOUT the promo first: `subtotal` here is the pre-discount number
  // the minimum is judged against, on both sides of the wire — the server runs
  // `isPromoRedeemable` against `priceCart`'s subtotal, which is pre-discount
  // by construction.
  const undiscounted = useMemo(
    () => computeCartTotals(items, taxRate),
    [items, taxRate],
  );

  // THE LOCAL GATE. Recomputed on every cart change, never over the network.
  const promoEligibility = useMemo(
    () =>
      appliedPromo === null
        ? null
        : promoStateForSubtotal(appliedPromo, undiscounted.subtotal),
    [appliedPromo, undiscounted.subtotal],
  );
  const promoIneligibleShortBy =
    promoEligibility !== null && !promoEligibility.eligible
      ? promoEligibility.shortBy
      : null;

  // The percent reaches the money math ONLY through the shared function, and
  // only when the local gate passes — so the totals the customer reads and the
  // hint explaining why there is no discount can never contradict each other.
  const { subtotal, discount, tax, total } = useMemo(
    () =>
      appliedPromo !== null && promoEligibility?.eligible
        ? computeCartTotals(items, taxRate, appliedPromo.percent)
        : undiscounted,
    [appliedPromo, promoEligibility, items, taxRate, undiscounted],
  );

  const itemCount = useMemo(
    () => items.reduce((sum, item) => sum + item.quantity, 0),
    [items],
  );

  /**
   * Check one code and move the cart to whatever the answer implies. Shared by
   * the customer's Apply button and the load-time re-check so a verdict is
   * acted on identically whoever asked for it.
   *
   * `known` is the attached promo ONLY when it is the same code — replacing
   * AUGUST2026 with a typo must not put AUGUST2026's percent on the typo.
   */
  const runPromoCheck = useCallback(
    async (canonical: string): Promise<PromoCheckOutcome> => {
      const known =
        appliedPromo !== null && appliedPromo.code === canonical
          ? appliedPromo
          : null;
      // Superseded-check: if the customer acts again (apply/remove) while this
      // request is in flight, the late answer must not clobber their action —
      // e.g. Remove during the load re-check silently re-attaching the code.
      const seq = promoActionSeqRef.current;
      const { status, body } = await postPromoCheck(
        canonical,
        undiscounted.subtotal,
      );
      const outcome = interpretPromoCheck(canonical, status, body, known);
      if (promoActionSeqRef.current !== seq) return outcome;

      switch (outcome.kind) {
        case "applied":
          setAppliedPromo(outcome.promo);
          break;
        case "below_min":
        case "degraded":
          // Attach only what the answer actually supports: on a fresh apply
          // both of these carry no percent, so there is nothing to attach.
          if (outcome.promo !== null) setAppliedPromo(outcome.promo);
          break;
        case "invalid":
          // Detach only the code that was just declared dead. A bad code typed
          // while a good one is applied must not cost the good one.
          if (known !== null) setAppliedPromo(null);
          break;
        case "rate_limited":
          // Nothing was learned about the code; leave the cart exactly as is.
          break;
      }
      return outcome;
    },
    [appliedPromo, undiscounted.subtotal],
  );

  const applyPromo = useCallback(
    async (rawCode: string): Promise<PromoCheckOutcome> => {
      const canonical = normalizeCartPromoCode(rawCode);
      // Not a code at all — answered locally, without spending a request.
      if (canonical === null) return { kind: "invalid" };
      promoActionSeqRef.current += 1;
      return runPromoCheck(canonical);
    },
    [runPromoCheck],
  );

  const removePromo = useCallback(() => {
    promoActionSeqRef.current += 1;
    setAppliedPromo(null);
    setPromoNotice(null);
  }, []);

  const updatePromoPercent = useCallback(
    (percent: number, minSubtotal: number | null) => {
      // Both fields come from the server's PROMO_CHANGED body — adopting the
      // percent without the row's CURRENT minimum would leave the local gate
      // on a stale cache (discount silently withheld after a lowered minimum).
      setAppliedPromo((prev) =>
        prev === null
          ? prev
          : { ...prev, percent, minSubtotal, unverified: false },
      );
    },
    [],
  );

  const dismissPromoNotice = useCallback(() => setPromoNotice(null), []);

  // THE load-time re-check, owned by the provider (both mounted CartSummaries
  // used to trigger it — a manual apply then re-fired the trigger and spent a
  // second request; S7 validator finding). One shot per page load, armed as
  // soon as hydration completes whether or not a promo was restored.
  useEffect(() => {
    if (!promoHydrated) return;
    if (revalidateStartedRef.current) return;
    revalidateStartedRef.current = true;
    if (appliedPromo === null) return;
    const code = appliedPromo.code;
    // Fire-and-forget: nothing here blocks the page, and the outcome is applied
    // by `runPromoCheck`. The notice exists so a code that died between page
    // views is REPORTED rather than quietly subtracted from the total.
    //
    // Justified disable (6th in the repo, all documented): every setState on
    // this path runs inside the fetch's resolution callback — the rule's own
    // sanctioned "subscribe to an external system" shape — but the linter
    // cannot see through `runPromoCheck` to prove it. Nothing sets state
    // synchronously in this effect body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void runPromoCheck(code).then((outcome) => {
      if (outcome.kind === "invalid") setPromoNotice(promoRemovedNotice(code));
    });
  }, [promoHydrated, appliedPromo, runPromoCheck]);

  const value: CartContextValue = {
    items,
    addItem,
    updateItemQuantity,
    updateItemNotes,
    removeItem,
    duplicateItem,
    clearCart,
    taxRate,
    subtotal,
    discount,
    tax,
    total,
    appliedPromo,
    promoIneligibleShortBy,
    applyPromo,
    removePromo,
    updatePromoPercent,
    promoNotice,
    dismissPromoNotice,
    itemCount,
    lastAddedMessage,
    checkoutSheetOpen,
    setCheckoutSheetOpen,
  };

  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) {
    throw new Error("useCart must be used within a CartProvider");
  }
  return ctx;
}

