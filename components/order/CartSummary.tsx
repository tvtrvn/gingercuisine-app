import { useCart } from "@/components/cart/cart-context";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardBody } from "@/components/ui/Card";
import { CURRENCY, PAY_IN_PERSON_NOTICE } from "@/lib/config";
import {
  PROMO_COPY,
  promoAppliedMessage,
  promoBelowMinMessage,
  promoDiscountLabel,
  promoShortByHint,
} from "@/lib/promoCart";
import { formatCurrency } from "@/lib/utils";
import { Minus, Plus, X } from "lucide-react";
import { useId, useRef, useState } from "react";

export function CartSummary() {
  const {
    items,
    subtotal,
    discount,
    tax,
    total,
    taxRate,
    updateItemQuantity,
    updateItemNotes,
    removeItem,
    duplicateItem,
    appliedPromo,
    promoIneligibleShortBy,
    promoNotice,
    dismissPromoNotice,
  } = useCart();

  // Which lines have their note field revealed. Lines that already carry a note
  // are treated as open (see isNoteOpen) so an existing note is never hidden.
  const [openNotes, setOpenNotes] = useState<Record<string, boolean>>({});
  function isNoteOpen(id: string, hasNote: boolean) {
    return openNotes[id] ?? hasNote;
  }

  // (The load-time promo re-check lives in the PROVIDER now — a
  // CartSummary-triggered call re-fired on the first manual apply and spent a
  // second request; S7 validator finding.)

  if (items.length === 0) {
    return (
      <Card className="border-dashed border-neutral-300 bg-neutral-50/80">
        <CardBody className="py-8 text-center text-sm text-neutral-600">
          Your cart is empty. Browse the menu to add dishes.
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <CardBody className="space-y-5 p-4 sm:p-5">
        <h2 className="text-base font-semibold tracking-tight text-neutral-900">
          Your order
        </h2>
        <ul className="space-y-4 text-sm">
          {items.map((item) => {
            const effectiveUnitPrice = item.unitPrice ?? item.price;
            return (
              <li
                key={item.id}
                className="space-y-3 border-b border-neutral-100 pb-4 last:border-none last:pb-0"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-semibold text-neutral-900">{item.name}</p>
                    <p className="text-xs text-neutral-600">
                      {formatCurrency(effectiveUnitPrice)} each
                    </p>
                    {item.selectedFlavor && (
                      <p className="mt-1 text-xs text-neutral-600">
                        Flavor: {item.selectedFlavor.name}
                      </p>
                    )}
                    {item.selectedSize && (
                      <p className="mt-1 text-xs text-neutral-600">
                        Size: {item.selectedSize.label}
                      </p>
                    )}
                    {item.selectedAddons && item.selectedAddons.length > 0 && (
                      <p className="mt-1 text-xs text-neutral-600">
                        Add-ons:{" "}
                        {item.selectedAddons
                          .map(
                            (addon) =>
                              `${addon.name} (+${formatCurrency(addon.price)})`,
                          )
                          .join(", ")}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => removeItem(item.id)}
                    className="shrink-0 text-xs font-medium text-red-600 transition-colors hover:text-red-700"
                  >
                    Remove
                  </button>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-neutral-600">
                    Qty
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="Decrease quantity"
                      disabled={item.quantity <= 1}
                      onClick={() =>
                        updateItemQuantity(item.id, item.quantity - 1)
                      }
                      className="flex h-11 w-11 items-center justify-center rounded-lg border border-neutral-300 text-neutral-700 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Minus className="h-4 w-4" aria-hidden />
                    </button>
                    <span
                      className="w-9 text-center text-sm font-semibold tabular-nums text-neutral-900"
                      aria-live="polite"
                    >
                      {item.quantity}
                    </span>
                    <button
                      type="button"
                      aria-label="Increase quantity"
                      onClick={() =>
                        updateItemQuantity(item.id, item.quantity + 1)
                      }
                      className="flex h-11 w-11 items-center justify-center rounded-lg border border-neutral-300 text-neutral-700 transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
                    >
                      <Plus className="h-4 w-4" aria-hidden />
                    </button>
                  </div>
                </div>
                <div className="space-y-2">
                  {isNoteOpen(item.id, !!item.notes) ? (
                    <div>
                      <label
                        htmlFor={`notes-${item.id}`}
                        className="mb-1.5 block text-xs font-medium text-neutral-600"
                      >
                        Notes (e.g. allergies, no cilantro)
                      </label>
                      <textarea
                        id={`notes-${item.id}`}
                        value={item.notes ?? ""}
                        onChange={(e) =>
                          updateItemNotes(item.id, e.target.value)
                        }
                        rows={2}
                        className="w-full rounded-lg border border-neutral-300 px-3 py-2 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenNotes((prev) => ({ ...prev, [item.id]: true }))
                      }
                      className="text-xs font-medium text-brand-800 underline underline-offset-2 hover:text-brand-900"
                    >
                      Add note
                    </button>
                  )}
                  <p>
                    <button
                      type="button"
                      onClick={() => duplicateItem(item.id)}
                      className="text-[11px] font-medium text-brand-800 underline underline-offset-2 hover:text-brand-900"
                    >
                      Split one off for its own note
                    </button>
                  </p>
                </div>
              </li>
            );
          })}
        </ul>

        <div className="space-y-3 border-t border-neutral-100 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="success" dot className="text-xs">
              Pay in person at pickup
            </Badge>
          </div>
          <p className="text-xs leading-relaxed text-neutral-600">
            {PAY_IN_PERSON_NOTICE}
          </p>

          {promoNotice && (
            <div
              className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950"
              role="status"
            >
              <p className="min-w-0 flex-1">{promoNotice}</p>
              <button
                type="button"
                onClick={dismissPromoNotice}
                aria-label="Dismiss promo code notice"
                className="-m-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-amber-900 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
          )}

          <PromoField />

          <div className="space-y-2 rounded-xl border border-neutral-100 bg-neutral-50/80 px-4 py-3 text-sm">
            <div className="flex justify-between text-neutral-700">
              <span>Subtotal</span>
              <span className="tabular-nums font-medium">
                {formatCurrency(subtotal, CURRENCY)}
              </span>
            </div>
            {/* Between Subtotal and Tax so the customer can see that tax is
                charged on the reduced base and subtotal − discount + tax
                reconciles to total (plan §Client). */}
            {appliedPromo !== null && discount > 0 && (
              <div className="flex justify-between gap-3 text-brand-800">
                <span className="min-w-0 break-words">
                  {promoDiscountLabel(appliedPromo.code, appliedPromo.percent)}
                </span>
                <span className="shrink-0 tabular-nums font-medium">
                  {"−"}
                  {formatCurrency(discount, CURRENCY)}
                </span>
              </div>
            )}
            {/* The cart dropped under the code's minimum. No network call and no
                discount row — just the amount that brings it back, derived from
                the minimum cached when the code was applied. */}
            {promoIneligibleShortBy !== null && (
              <p className="text-xs text-neutral-600">
                {promoShortByHint(promoIneligibleShortBy)}
              </p>
            )}
            <div className="flex justify-between text-neutral-700">
              <span>Tax ({Math.round(taxRate * 100)}%)</span>
              <span className="tabular-nums font-medium">
                {formatCurrency(tax, CURRENCY)}
              </span>
            </div>
            <div className="flex justify-between border-t border-neutral-200 pt-2 text-base font-bold text-neutral-900">
              <span>Total</span>
              <span className="tabular-nums">
                {formatCurrency(total, CURRENCY)}
              </span>
            </div>
          </div>
        </div>
      </CardBody>
    </Card>
  );
}

/**
 * The "Have a promo code?" disclosure (owner ruling #10), and the applied state
 * it becomes. It lives INSIDE `CartSummary` on purpose: the order page renders
 * the summary in both the mobile checkout sheet and the desktop column, so
 * anything placed beside it would have to be written twice and could drift.
 *
 * Its own draft/message state is local, which means the two mounted instances
 * on a small screen each keep their own — only one of them is ever visible, and
 * the applied promo itself (the part that moves money) lives in the cart
 * context where there is exactly one copy.
 */
function PromoField() {
  const { appliedPromo, applyPromo, removePromo } = useCart();
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{
    message: string;
    ok: boolean;
  } | null>(null);

  async function handleApply() {
    setPending(true);
    setResult(null);
    // `applyPromo` normalizes, calls the check endpoint, and has already moved
    // the cart by the time it resolves — everything below is wording.
    const outcome = await applyPromo(draft);
    setPending(false);

    switch (outcome.kind) {
      case "applied":
        setResult({
          message: promoAppliedMessage(
            outcome.promo.code,
            outcome.promo.percent,
          ),
          ok: true,
        });
        settle();
        break;
      case "below_min":
        setResult({
          message: promoBelowMinMessage(outcome.minSubtotal),
          ok: false,
        });
        // Attached anyway (a live code on a small cart) — clear the field so the
        // applied state can take over and the hint explains the rest.
        if (outcome.promo !== null) settle();
        break;
      case "rate_limited":
        setResult({ message: PROMO_COPY.rateLimited, ok: false });
        break;
      case "degraded":
        if (outcome.promo !== null) {
          setResult({ message: PROMO_COPY.degradedKept, ok: true });
          settle();
        } else {
          setResult({ message: PROMO_COPY.degradedUnattached, ok: false });
        }
        break;
      case "invalid":
        setResult({ message: PROMO_COPY.genericFailure, ok: false });
        // Keep the draft (they may fix a typo) but pre-select it so one
        // keystroke replaces it — and the submit guard's "apply or clear"
        // wording has a one-gesture way out.
        inputRef.current?.select();
        break;
    }
  }

  /** Clear the field and drop the iOS keyboard once a code has stuck. */
  function settle() {
    setDraft("");
    inputRef.current?.blur();
  }

  if (appliedPromo !== null) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-brand-200 bg-brand-50 px-3 py-2">
          <p className="min-w-0 text-xs text-brand-950">
            <span className="font-semibold">Promo code applied:</span>{" "}
            <span className="break-all font-mono">{appliedPromo.code}</span>
          </p>
          <button
            type="button"
            onClick={() => {
              removePromo();
              setResult(null);
              setExpanded(false);
            }}
            className="flex h-11 min-w-11 shrink-0 items-center justify-center rounded-lg px-2 text-xs font-medium text-red-600 transition-colors hover:bg-red-50 hover:text-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1"
          >
            Remove
          </button>
        </div>
        {appliedPromo.unverified ? (
          // The load-time re-check could not reach the server (plan §Client:
          // an outage must never read as a dead code). The code stays attached
          // and the order POST is the verdict — say so, out loud.
          <p role="status" className="text-xs text-brand-800">
            {PROMO_COPY.degradedKept}
          </p>
        ) : null}
        <p aria-live="polite" className="text-xs text-brand-800">
          {result?.ok ? result.message : ""}
        </p>
      </div>
    );
  }

  if (!expanded) {
    return (
      <div className="space-y-2">
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-expanded={false}
          className="flex min-h-11 items-center text-xs font-semibold text-brand-800 underline underline-offset-2 transition-colors hover:text-brand-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
        >
          Have a promo code?
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <label
        htmlFor={inputId}
        className="block text-xs font-medium text-neutral-700"
      >
        Promo code
      </label>
      <div className="flex items-start gap-2">
        <input
          ref={inputRef}
          id={inputId}
          data-promo-input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setResult(null);
          }}
          onKeyDown={(e) => {
            // The summary is not a form, so Enter would otherwise do nothing.
            if (e.key === "Enter" && draft.trim() !== "" && !pending) {
              e.preventDefault();
              void handleApply();
            }
          }}
          readOnly={pending}
          // Phone keyboards volunteer sentence case, autocorrect and spelling
          // suggestions; every one of them mangles a code (a11y floor).
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
          maxLength={32}
          placeholder="AUGUST2026"
          aria-describedby={result ? `${inputId}-result` : undefined}
          className="min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 py-2.5 font-mono text-sm uppercase tracking-wide text-neutral-900 shadow-sm transition-colors placeholder:font-sans placeholder:normal-case placeholder:tracking-normal placeholder:text-neutral-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 read-only:bg-neutral-50"
        />
        <Button
          type="button"
          size="md"
          variant="outline"
          loading={pending}
          disabled={draft.trim() === ""}
          onClick={() => void handleApply()}
          className="shrink-0"
        >
          Apply
        </Button>
      </div>
      {/* One polite live region for every outcome: the result is announced to a
          screen reader and printed for everyone else, never colour alone. */}
      <p
        id={`${inputId}-result`}
        aria-live="polite"
        className={`text-xs ${result?.ok ? "text-brand-800" : "text-red-600"}`}
      >
        {result?.message ?? ""}
      </p>
    </div>
  );
}
