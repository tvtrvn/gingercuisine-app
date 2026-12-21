"use client";

import Link from "next/link";
import { useState } from "react";
import { ArrowLeft, Check, Copy, History, Plus, Sparkles, Trash2, X } from "lucide-react";

import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card, CardBody } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import {
  formatPromoCodeForDisplay,
  formatPromoDayInput,
  formatPromoLastUsed,
  formatPromoWindow,
  promoChip,
  promoErrorMessage,
  promoKindLabel,
  toPromoRow,
  type PromoRow,
  type PromoRowSource,
} from "@/lib/promoPresentation";
import { formatCurrency } from "@/lib/utils";

/**
 * Promo-code management for the owner. Same shape as `MenuManager`: a server
 * component gates the page and hands over the first rows, this client manager
 * owns every mutation, and each one ends in a refresh re-GET so the table shows
 * what the database actually holds rather than what we hoped it would hold.
 *
 * Row actions use `size="md"` (min-h-11 = 44px, the same floor the order board's
 * status buttons use) because this page is worked on a tablet.
 */

/** A discount at or above this is worth a second tap — 5 and 50 are one key apart. */
const HIGH_PERCENT = 50;

const REFRESH_FAILED =
  "The list couldn't be refreshed. Reload the page to see the latest.";

/** Copy the plan's words exactly — the owner reads this once and acts on it. */
const EXPIRY_HELPER = "Code works through the end of this day (Toronto time).";

const EMPTY_STATE =
  "No promo codes yet. Create a seasonal code (like AUGUST2026) everyone can use, or generate a one-time code for a single customer.";

interface PromoMutationResult {
  promo?: PromoRowSource;
}

/**
 * POST/PATCH/DELETE against the promos API, surfacing the server's own words.
 * Both of the API's rejection shapes — a plain sentence and Zod's `flatten()`
 * object — collapse to a readable string in `promoErrorMessage`, and a dead
 * connection lands in the same `Error` the callers already display.
 */
async function mutate(
  method: "POST" | "PATCH" | "DELETE",
  body: unknown,
): Promise<PromoMutationResult> {
  let res: Response;
  try {
    res = await fetch("/api/dashboard/promos", {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    // Tablet dropped its wifi mid-tap. Nothing was sent, so nothing changed.
    throw new Error("Couldn't reach the server. Check the connection and try again.");
  }

  let payload: unknown = null;
  try {
    payload = await res.json();
  } catch {
    /* an empty or non-JSON body is fine — the status still carries the story */
  }

  if (!res.ok) throw new Error(promoErrorMessage(payload, res.status));
  return (payload ?? {}) as PromoMutationResult;
}

/** Fat-finger guard on the way to the server, for create, generate AND edit. */
function confirmHighPercent(percent: number): boolean {
  if (percent < HIGH_PERCENT) return true;
  return window.confirm(
    `${percent}% off is a big discount — every order using this code pays ${100 - percent}% of the food total. Save it anyway?`,
  );
}

// ───────────────────────── Create / edit form ────────────────────────────

interface PromoFormValues {
  code: string; // create only; ignored when editing (`kind` and code never move)
  label: string;
  percent: string;
  minSubtotal: string;
  startsAt: string; // "YYYY-MM-DD" Toronto day, or ""
  expiresAt: string;
}

function PromoForm({
  initial,
  onCancel,
  onSubmit,
}: {
  initial?: PromoRow;
  onCancel: () => void;
  onSubmit: (values: PromoFormValues) => Promise<void>;
}) {
  const [code, setCode] = useState("");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [percent, setPercent] = useState(initial ? String(initial.percent) : "");
  const [minSubtotal, setMinSubtotal] = useState(
    initial && initial.minSubtotal !== null ? String(initial.minSubtotal) : "",
  );
  const [startsAt, setStartsAt] = useState(
    formatPromoDayInput(initial?.startsAt ?? null),
  );
  const [expiresAt, setExpiresAt] = useState(
    formatPromoDayInput(initial?.expiresAt ?? null),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    setError(null);
    const trimmedCode = code.trim();
    if (!initial && trimmedCode === "") {
      return setError("Enter a code, like AUGUST2026.");
    }
    const percentNum = Number(percent);
    if (!Number.isInteger(percentNum) || percentNum < 1 || percentNum > 100) {
      return setError("Enter a whole discount between 1 and 100.");
    }
    if (minSubtotal.trim() !== "") {
      const min = Number(minSubtotal);
      if (!Number.isFinite(min) || min <= 0) {
        return setError("Enter a minimum order amount, or leave it blank.");
      }
    }
    if (!confirmHighPercent(percentNum)) return;

    setSaving(true);
    try {
      await onSubmit({ code: trimmedCode, label, percent, minSubtotal, startsAt, expiresAt });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {!initial && (
          <Input
            label="Code customers type"
            name="promo-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            helperText="Letters and numbers, up to 24 characters."
          />
        )}
        <Input
          label="Label (only you see this)"
          name="promo-label"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <Input
          label="Discount %"
          name="promo-percent"
          type="number"
          inputMode="numeric"
          step="1"
          min="1"
          max="100"
          value={percent}
          onChange={(e) => setPercent(e.target.value)}
        />
        <Input
          label="Minimum order (optional)"
          name="promo-min"
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          value={minSubtotal}
          onChange={(e) => setMinSubtotal(e.target.value)}
          helperText="Leave blank for no minimum."
        />
        <Input
          label="Starts (optional)"
          name="promo-starts"
          type="date"
          value={startsAt}
          onChange={(e) => setStartsAt(e.target.value)}
          helperText="Blank means it works right away."
        />
        <Input
          label="Ends (optional)"
          name="promo-expires"
          type="date"
          value={expiresAt}
          onChange={(e) => setExpiresAt(e.target.value)}
          helperText={EXPIRY_HELPER}
        />
      </div>

      {error && (
        <p
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
          role="alert"
        >
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="md" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="button" size="md" loading={saving} onClick={() => void handleSubmit()}>
          {initial ? "Save changes" : "Create code"}
        </Button>
      </div>
    </div>
  );
}

// ───────────────────────── Generate one-time code ────────────────────────

function GenerateForm({
  onCancel,
  onSubmit,
}: {
  onCancel: () => void;
  onSubmit: (values: { label: string; percent: string; expiresAt: string }) => Promise<void>;
}) {
  const [label, setLabel] = useState("");
  const [percent, setPercent] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit() {
    setError(null);
    const percentNum = Number(percent);
    if (!Number.isInteger(percentNum) || percentNum < 1 || percentNum > 100) {
      return setError("Enter a whole discount between 1 and 100.");
    }
    if (!confirmHighPercent(percentNum)) return;

    setSaving(true);
    try {
      await onSubmit({ label, percent, expiresAt });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't generate a code.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="border-brand-200">
      <CardBody className="space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-neutral-900">
              Generate a one-time code
            </h2>
            <p className="text-xs text-neutral-600">
              We invent the code. It works for exactly one order, then retires itself.
            </p>
          </div>
          <button
            type="button"
            aria-label="Close generate form"
            onClick={onCancel}
            className="-mr-2 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center text-neutral-400 hover:text-neutral-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Input
            label="Discount %"
            name="generate-percent"
            type="number"
            inputMode="numeric"
            step="1"
            min="1"
            max="100"
            value={percent}
            onChange={(e) => setPercent(e.target.value)}
          />
          <Input
            label="Label (only you see this)"
            name="generate-label"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <Input
            label="Ends (optional)"
            name="generate-expires"
            type="date"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
            helperText={EXPIRY_HELPER}
          />
        </div>

        {error && (
          <p
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800"
            role="alert"
          >
            {error}
          </p>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" size="md" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" size="md" loading={saving} onClick={() => void handleSubmit()}>
            Generate code
          </Button>
        </div>
      </CardBody>
    </Card>
  );
}

/**
 * The generated code, big enough to read across a counter and selectable by
 * hand. The copy button is the convenience; the panel is the guarantee — iPad
 * Safari refuses clipboard writes often enough that a copy-only handoff would
 * lose the code the customer is standing there waiting for.
 */
function GeneratedCodePanel({
  promo,
  onDismiss,
}: {
  promo: PromoRow;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const shown = formatPromoCodeForDisplay(promo.code);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(shown);
      setCopyFailed(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 3000);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <Card className="border-brand-300 bg-brand-50/60">
      <CardBody className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-widest text-brand-700">
              New one-time code
            </p>
            <p className="text-sm text-neutral-700">
              {promo.percent}% off one order. Give it to the customer now — it also
              stays in the list below.
            </p>
          </div>
          <button
            type="button"
            aria-label="Dismiss new code"
            onClick={onDismiss}
            className="-mr-2 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center text-neutral-400 hover:text-neutral-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="select-all break-all rounded-xl border border-brand-200 bg-white px-4 py-4 text-center font-mono text-2xl font-bold tracking-widest text-neutral-900 md:text-3xl">
          {shown}
        </p>

        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => void handleCopy()}
            iconLeft={
              copied ? (
                <Check className="h-4 w-4" aria-hidden />
              ) : (
                <Copy className="h-4 w-4" aria-hidden />
              )
            }
          >
            {copied ? "Copied" : "Copy code"}
          </Button>
          {copyFailed && (
            <p className="text-xs font-medium text-amber-800" role="alert">
              Copying didn&apos;t work on this device — select the code above and copy it.
            </p>
          )}
        </div>
      </CardBody>
    </Card>
  );
}

// ───────────────────────── Main ──────────────────────────────────────────

export function PromoManager({
  restaurantName,
  initialPromos,
}: {
  restaurantName: string;
  initialPromos: PromoRow[];
}) {
  const [promos, setPromos] = useState<PromoRow[]>(initialPromos);
  // One clock for the whole table, re-read on every refresh: per-row `new Date()`
  // calls would disagree with each other and with the server-rendered markup.
  const [now, setNow] = useState(() => new Date());
  const [creating, setCreating] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [generated, setGenerated] = useState<PromoRow | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh() {
    try {
      const res = await fetch("/api/dashboard/promos", { cache: "no-store" });
      if (!res.ok) {
        setError(REFRESH_FAILED);
        return;
      }
      const data = await res.json();
      // `toPromoRow` again on the way in: the GET returns whole rows, including
      // the claim token, and this is where it stops.
      setPromos((data.promos as PromoRowSource[]).map(toPromoRow));
      setNow(new Date());
    } catch {
      setError(REFRESH_FAILED);
    }
  }

  /**
   * Success note. It deliberately does NOT clear `error`: a write can succeed
   * while the refresh re-GET fails, and "Promo code created." next to "the list
   * couldn't be refreshed" is the honest pair. Each action clears the previous
   * error itself, before it starts.
   */
  function flash(message: string) {
    setStatus(message);
    window.setTimeout(() => setStatus((s) => (s === message ? null : s)), 4000);
  }

  /** Row actions have no form of their own, so their failures land up here. */
  function fail(err: unknown, fallback: string) {
    setStatus(null);
    setError(err instanceof Error ? err.message : fallback);
  }

  async function createSeasonal(values: PromoFormValues) {
    setError(null);
    await mutate("POST", {
      mode: "create",
      code: values.code,
      label: values.label.trim() || undefined,
      percent: Number(values.percent),
      minSubtotal: values.minSubtotal.trim() ? Number(values.minSubtotal) : undefined,
      startsAt: values.startsAt || undefined,
      expiresAt: values.expiresAt || undefined,
    });
    setCreating(false);
    await refresh();
    flash("Promo code created.");
  }

  async function generateOneTime(values: {
    label: string;
    percent: string;
    expiresAt: string;
  }) {
    setError(null);
    const result = await mutate("POST", {
      mode: "generate",
      label: values.label.trim() || undefined,
      percent: Number(values.percent),
      expiresAt: values.expiresAt || undefined,
    });
    setGenerating(false);
    if (result.promo) setGenerated(toPromoRow(result.promo));
    await refresh();
    flash("One-time code generated.");
  }

  async function saveEdit(promo: PromoRow, values: PromoFormValues) {
    setError(null);
    await mutate("PATCH", {
      action: "edit",
      id: promo.id,
      // The whole window goes every time. The API only cross-checks
      // start-before-end when it receives BOTH ends, so sending halves is how a
      // backwards window would slip past it. `null` clears a field.
      patch: {
        label: values.label.trim() || null,
        percent: Number(values.percent),
        minSubtotal: values.minSubtotal.trim() ? Number(values.minSubtotal) : null,
        startsAt: values.startsAt || null,
        expiresAt: values.expiresAt || null,
      },
    });
    setEditingId(null);
    await refresh();
    flash("Changes saved.");
  }

  async function toggleActive(promo: PromoRow) {
    const shown = formatPromoCodeForDisplay(promo.code);
    setError(null);
    try {
      await mutate("PATCH", { action: "toggle", id: promo.id, active: !promo.active });
      await refresh();
      flash(promo.active ? `${shown} is off.` : `${shown} is on.`);
    } catch (err) {
      fail(err, "Couldn't change that code.");
    }
  }

  async function releaseBurned(promo: PromoRow) {
    const shown = formatPromoCodeForDisplay(promo.code);
    const usedOn = promo.redeemedByOrderCode
      ? ` It was used on order ${promo.redeemedByOrderCode}.`
      : "";
    if (
      !window.confirm(
        `Let ${shown} be used again?${usedOn} Whoever has this code will be able to place one more discounted order.`,
      )
    ) {
      return;
    }
    setError(null);
    try {
      await mutate("PATCH", { action: "release", id: promo.id });
      await refresh();
      flash(`${shown} can be used again.`);
    } catch (err) {
      fail(err, "Couldn't release that code.");
    }
  }

  async function deletePromo(promo: PromoRow) {
    const shown = formatPromoCodeForDisplay(promo.code);
    const burned = promo.kind === "single_use" && promo.redeemedAt !== null;
    // Deleting a burned one-time code throws away the only link between an
    // order's discount and the code that granted it — name the order.
    const warning = burned
      ? `\n\nThis one-time code was already used${
          promo.redeemedByOrderCode ? ` on order ${promo.redeemedByOrderCode}` : ""
        }. Deleting it removes the record of which code that order's discount came from.`
      : "";
    if (!window.confirm(`Delete ${shown}? This cannot be undone.${warning}`)) return;
    setError(null);
    try {
      await mutate("DELETE", { id: promo.id });
      if (generated?.id === promo.id) setGenerated(null);
      await refresh();
      flash(`${shown} deleted.`);
    } catch (err) {
      fail(err, "Couldn't delete that code.");
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6 md:px-6">
      <header className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <Link
            href="/dashboard"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-700 hover:text-brand-800"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
            Back to orders
          </Link>
          <Link
            href="/dashboard/promos/history"
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-700 hover:text-brand-800"
          >
            <History className="h-3.5 w-3.5" aria-hidden />
            Change history
          </Link>
        </div>
        <h1 className="text-xl font-bold tracking-tight text-neutral-900 md:text-2xl">
          Promo codes
        </h1>
        <p className="text-sm text-neutral-600">
          {restaurantName} — seasonal codes anyone can type at checkout, and one-time
          codes for a single customer. Changes apply to new orders immediately.
        </p>
      </header>

      {status && (
        <p
          className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
          role="status"
        >
          {status}
        </p>
      )}

      {error && (
        <p
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
          role="alert"
        >
          {error}
        </p>
      )}

      {generated && (
        <GeneratedCodePanel promo={generated} onDismiss={() => setGenerated(null)} />
      )}

      <div className="flex flex-wrap gap-2">
        {!creating && (
          <Button
            type="button"
            size="md"
            onClick={() => {
              setCreating(true);
              setGenerating(false);
              setEditingId(null);
            }}
            iconLeft={<Plus className="h-4 w-4" aria-hidden />}
          >
            New seasonal code
          </Button>
        )}
        {!generating && (
          <Button
            type="button"
            variant="outline"
            size="md"
            onClick={() => {
              setGenerating(true);
              setCreating(false);
              setEditingId(null);
            }}
            iconLeft={<Sparkles className="h-4 w-4" aria-hidden />}
          >
            Generate one-time code
          </Button>
        )}
      </div>

      {creating && (
        <Card className="border-brand-200">
          <CardBody className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-neutral-900">
                  New seasonal code
                </h2>
                <p className="text-xs text-neutral-600">
                  Anyone who knows this code can use it, as often as they like, while
                  it is on.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close create form"
                onClick={() => setCreating(false)}
                className="-mr-2 -mt-1 inline-flex h-11 w-11 shrink-0 items-center justify-center text-neutral-400 hover:text-neutral-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <PromoForm onCancel={() => setCreating(false)} onSubmit={createSeasonal} />
          </CardBody>
        </Card>
      )}

      {generating && (
        <GenerateForm
          onCancel={() => setGenerating(false)}
          onSubmit={generateOneTime}
        />
      )}

      <div className="space-y-2">
        {promos.map((promo) => {
          const chip = promoChip(promo, now);
          const shown = formatPromoCodeForDisplay(promo.code);
          const burned = promo.kind === "single_use" && promo.redeemedAt !== null;
          return (
            <Card key={promo.id} data-testid={`promo-${promo.id}`} className="overflow-hidden">
              <div className="flex flex-wrap items-start gap-3 p-3 md:p-4">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-bold tracking-wide text-neutral-900">
                      {shown}
                    </span>
                    <Badge tone="neutral" className="text-[10px]">
                      {promoKindLabel(promo.kind)}
                    </Badge>
                    <Badge tone={chip.tone} className="text-[10px]">
                      {chip.label}
                    </Badge>
                  </div>
                  <p className="text-sm font-semibold text-neutral-900">
                    {promo.percent}% off
                    {promo.label ? ` — ${promo.label}` : ""}
                  </p>
                  <p className="text-xs text-neutral-500">
                    {promo.minSubtotal !== null
                      ? `Minimum ${formatCurrency(promo.minSubtotal)} · `
                      : ""}
                    {formatPromoWindow(promo)}
                  </p>
                  {promo.redeemedByOrderCode && (
                    <p className="text-xs text-neutral-500">
                      Used on order {promo.redeemedByOrderCode}
                    </p>
                  )}
                </div>

                {/* Times used is the leak detector for a seasonal code that got
                    shared further than the owner intended — so it is the number
                    you can read from across the counter. */}
                <div className="shrink-0 rounded-xl border border-neutral-200 bg-neutral-50 px-3 py-2 text-center">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-neutral-500">
                    Times used
                  </p>
                  <p className="text-2xl font-bold tabular-nums text-neutral-900">
                    {promo.timesRedeemed}
                  </p>
                  <p className="text-[11px] text-neutral-500">
                    Last: {formatPromoLastUsed(promo)}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 border-t border-neutral-100 bg-neutral-50/60 px-3 py-2 md:px-4">
                <Button
                  type="button"
                  size="md"
                  variant="outline"
                  onClick={() => void toggleActive(promo)}
                >
                  {promo.active ? "Turn off" : "Turn on"}
                </Button>
                <Button
                  type="button"
                  size="md"
                  variant="outline"
                  onClick={() => {
                    setEditingId((id) => (id === promo.id ? null : promo.id));
                    setCreating(false);
                    setGenerating(false);
                  }}
                >
                  {editingId === promo.id ? "Close" : "Edit"}
                </Button>
                {/* Release is the affordance that retires an orphaned claim, so
                    it only appears where there is a claim to give back. */}
                {burned && (
                  <Button
                    type="button"
                    size="md"
                    variant="outline"
                    onClick={() => void releaseBurned(promo)}
                  >
                    Release for reuse
                  </Button>
                )}
                <Button
                  type="button"
                  size="md"
                  variant="ghost"
                  className="ml-auto"
                  aria-label={`Delete ${shown}`}
                  onClick={() => void deletePromo(promo)}
                >
                  <Trash2 className="h-4 w-4 text-red-600" aria-hidden />
                </Button>
              </div>

              {editingId === promo.id && (
                <div className="space-y-3 border-t border-neutral-100 bg-neutral-50/60 p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-neutral-500">
                    Editing {shown}
                  </p>
                  <PromoForm
                    initial={promo}
                    onCancel={() => setEditingId(null)}
                    onSubmit={(values) => saveEdit(promo, values)}
                  />
                </div>
              )}
            </Card>
          );
        })}

        {promos.length === 0 && (
          <p className="rounded-xl border border-dashed border-neutral-300 bg-neutral-50 px-4 py-10 text-center text-sm text-neutral-500">
            {EMPTY_STATE}
          </p>
        )}
      </div>
    </div>
  );
}
