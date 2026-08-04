/**
 * setInterval that keeps full cadence while the tab is hidden. Browsers
 * throttle page timers in backgrounded tabs (Chrome clamps to ~1/min after a
 * few minutes), but dedicated-worker timers are exempt — so the tick runs in
 * a tiny inline worker and the page just listens. This is what lets the
 * dashboard keep polling (and the new-order chime keep ringing) when staff
 * have a different tab focused, matching delivery-app behavior.
 *
 * Falls back to a plain page interval where Workers/Blob URLs are
 * unavailable — everything still works, just at the browser's throttled
 * background cadence (ring up to ~1 min late instead of ~1 poll).
 *
 * Returns a stop function; callers treat it exactly like clearInterval.
 */
export function startBackgroundTicker(
  onTick: () => void,
  intervalMs: number,
): () => void {
  try {
    const src = `setInterval(function () { postMessage(0); }, ${Math.max(250, Math.floor(intervalMs))});`;
    const url = URL.createObjectURL(
      new Blob([src], { type: "text/javascript" }),
    );
    const worker = new Worker(url);
    // The worker holds its own reference to the compiled script; the blob URL
    // can be released immediately.
    URL.revokeObjectURL(url);
    worker.onmessage = () => onTick();
    return () => worker.terminate();
  } catch {
    const id = setInterval(onTick, intervalMs);
    return () => clearInterval(id);
  }
}
