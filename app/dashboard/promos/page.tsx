import { redirect } from "next/navigation";

import { PromoManager } from "@/components/dashboard/PromoManager";
import { RESTAURANT_NAME } from "@/lib/config";
import { toPromoRow } from "@/lib/promoPresentation";
import { listPromos } from "@/lib/promoStore";
import { hasDashboardSession } from "@/lib/requireDashboardSession";

export const dynamic = "force-dynamic";

export default async function DashboardPromosPage() {
  if (!(await hasDashboardSession())) {
    redirect("/dashboard/login");
  }

  const promos = await listPromos();

  // `toPromoRow` is the seam that drops `claimToken` (and normalizes Dates to
  // the ISO strings the refresh re-GET also delivers) — the claim secret never
  // reaches the browser, on this render or any later one.
  return (
    <PromoManager
      restaurantName={RESTAURANT_NAME}
      initialPromos={promos.map(toPromoRow)}
    />
  );
}
