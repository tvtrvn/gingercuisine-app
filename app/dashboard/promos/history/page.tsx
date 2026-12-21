import Link from "next/link";
import { redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";

import { Badge, type BadgeProps } from "@/components/ui/Badge";
import { RESTAURANT_NAME } from "@/lib/config";
import { getPromoAuditLog, type PromoAuditAction } from "@/lib/promoAudit";
import { formatPromoDateTime } from "@/lib/promoPresentation";
import { hasDashboardSession } from "@/lib/requireDashboardSession";

export const dynamic = "force-dynamic";

/** The owner's words for each logged action, with a tone that matches its weight. */
const ACTION: Record<
  PromoAuditAction,
  { label: string; tone: BadgeProps["tone"] }
> = {
  created: { label: "Created", tone: "success" },
  generated: { label: "Generated", tone: "success" },
  edited: { label: "Updated", tone: "info" },
  toggled: { label: "On / off", tone: "warning" },
  deleted: { label: "Deleted", tone: "danger" },
  released: { label: "Released", tone: "info" },
  release_failed: { label: "Release failed", tone: "danger" },
  reclaimed: { label: "Re-claimed", tone: "info" },
  reopen_reclaim_failed: { label: "Re-claim failed", tone: "danger" },
};

/**
 * A fingerprint of who made the change. `actor` is already either a hashed
 * session key or an IP (never a raw token, see `dashboardRateLimitKey`); a short
 * prefix is enough to tell two devices apart without pasting a hash at the
 * owner.
 */
function actorFingerprint(actor: string): string {
  const [scheme, value = ""] = actor.split(":");
  return scheme === "sess" ? `Signed in · ${value.slice(0, 6)}` : actor;
}

export default async function DashboardPromoHistoryPage() {
  if (!(await hasDashboardSession())) {
    redirect("/dashboard/login");
  }

  // The log is appended to, so the newest entry is last. The owner reads it the
  // other way round.
  const entries = (await getPromoAuditLog()).slice().reverse();

  return (
    <div className="mx-auto max-w-2xl space-y-6 px-4 py-6 md:px-6">
      <header className="space-y-2">
        <Link
          href="/dashboard/promos"
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-brand-700 hover:text-brand-800"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
          Back to promo codes
        </Link>
        <h1 className="text-xl font-bold tracking-tight text-neutral-900 md:text-2xl">
          Promo code history
        </h1>
        <p className="text-sm text-neutral-600">
          {RESTAURANT_NAME} — every promo code change, newest first. Times are
          Toronto time.
        </p>
      </header>

      {entries.length === 0 ? (
        <p className="rounded-xl border border-dashed border-neutral-300 bg-neutral-50 px-4 py-10 text-center text-sm text-neutral-500">
          No promo code changes recorded yet. Creating, editing, or releasing a code
          will appear here.
        </p>
      ) : (
        <ul className="space-y-2">
          {entries.map((entry, i) => {
            const action = ACTION[entry.action] ?? ACTION.edited;
            return (
              <li
                key={`${entry.at}-${i}`}
                className="rounded-xl border border-neutral-200 bg-white p-3 md:p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge tone={action.tone}>{action.label}</Badge>
                  <time
                    dateTime={entry.at}
                    className="shrink-0 text-xs text-neutral-400"
                  >
                    {formatPromoDateTime(entry.at)}
                  </time>
                </div>
                <p className="mt-2 text-sm text-neutral-700">{entry.summary}</p>
                <p className="mt-1 text-[11px] text-neutral-400">
                  {actorFingerprint(entry.actor)}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
