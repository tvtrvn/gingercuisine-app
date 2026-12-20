// Amber pill on every page of the staging (Vercel Preview) site. Dark text
// #1c1917 on amber #fbbf24 is 10.48:1 (WCAG AA needs 4.5:1).
export function StagingMarker() {
  return (
    <div
      role="status"
      className="pointer-events-none fixed left-1/2 top-0 z-[9999] -translate-x-1/2 rounded-b-md bg-[#fbbf24] px-2 py-px text-[10px] font-semibold leading-tight text-[#1c1917]"
    >
      STAGING · test site
    </div>
  );
}
