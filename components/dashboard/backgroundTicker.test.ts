import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startBackgroundTicker } from "./backgroundTicker";

/**
 * Node has no Worker/Blob URL, so these exercise the documented fallback
 * branch (plain interval). The worker branch is behaviorally identical from
 * the caller's side: tick callback + stop function.
 */
describe("startBackgroundTicker (fallback branch)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ticks on the given cadence", () => {
    const onTick = vi.fn();
    const stop = startBackgroundTicker(onTick, 1000);
    vi.advanceTimersByTime(3500);
    expect(onTick).toHaveBeenCalledTimes(3);
    stop();
  });

  it("stop() halts ticking permanently", () => {
    const onTick = vi.fn();
    const stop = startBackgroundTicker(onTick, 1000);
    vi.advanceTimersByTime(1500);
    stop();
    vi.advanceTimersByTime(5000);
    expect(onTick).toHaveBeenCalledTimes(1);
  });
});
