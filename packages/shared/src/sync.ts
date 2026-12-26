import type { PartyPlaybackState } from "./protocol";

export const DRIFT_IGNORE_SECONDS = 0.06;
export const DRIFT_APPLY_TOLERANCE_SECONDS = 0.15;
export const DRIFT_SOFT_CORRECTION_MAX_SECONDS = 1.2;
export const MAX_PLL_RATE_DELTA = 0.05;
const MIN_PLL_RATE_DELTA = 0.015;
const PLL_PROPORTIONAL_GAIN = 0.12;
const MAX_CLOCK_SAMPLE_RTT_MS = 10_000;
const CLOCK_SAMPLE_WINDOW_SIZE = 8;

export function currentPlaybackPositionSeconds(
  playback: PartyPlaybackState,
  nowMs = Date.now(),
): number {
  const base = Math.max(0, playback.positionSeconds);
  const position = playback.paused
    ? base
    : Math.max(0, base + Math.max(0, (nowMs - playback.effectiveAtMs) / 1000));
  const duration = playback.track?.durationSeconds;
  if (duration !== undefined && Number.isFinite(duration) && duration > 0) {
    return Math.min(position, duration);
  }
  return position;
}

export function estimateClockOffsetMs(
  clientSentAtMs: number,
  clientReceivedAtMs: number,
  serverSentAtMs: number,
): number {
  const roundTripMs = clientReceivedAtMs - clientSentAtMs;
  const estimatedServerAtReceiveMs = serverSentAtMs + roundTripMs / 2;
  return estimatedServerAtReceiveMs - clientReceivedAtMs;
}

export function shouldCorrectDrift(
  localPositionSeconds: number,
  playback: PartyPlaybackState,
  nowMs = Date.now(),
): boolean {
  return !isWithinPlaybackDrift(
    localPositionSeconds,
    playback,
    nowMs,
    DRIFT_IGNORE_SECONDS,
  );
}

export function playbackDriftSeconds(
  localPositionSeconds: number,
  playback: PartyPlaybackState,
  nowMs = Date.now(),
): number {
  return localPositionSeconds - currentPlaybackPositionSeconds(playback, nowMs);
}

export function isWithinPlaybackDrift(
  localPositionSeconds: number,
  playback: PartyPlaybackState,
  nowMs = Date.now(),
  toleranceSeconds = DRIFT_IGNORE_SECONDS,
): boolean {
  const expected = currentPlaybackPositionSeconds(playback, nowMs);
  return Math.abs(localPositionSeconds - expected) <= toleranceSeconds;
}

/**
 * Continuous proportional playback-rate controller (PLL) for smooth drift
 * convergence without hard-seeking or periodic rate resets.
 *
 * Returns `1` inside the deadband, a smooth rate in `[0.95, 1.05]` inside the
 * soft-correction window, or `null` when drift exceeds the soft window and
 * requires a hard seek.
 */
export function computePllPlaybackRate(driftSeconds: number): number | null {
  const absDrift = Math.abs(driftSeconds);
  if (absDrift <= DRIFT_IGNORE_SECONDS) return 1;
  if (absDrift > DRIFT_SOFT_CORRECTION_MAX_SECONDS) return null;

  const delta = Math.max(
    MIN_PLL_RATE_DELTA,
    Math.min(MAX_PLL_RATE_DELTA, absDrift * PLL_PROPORTIONAL_GAIN),
  );
  // Positive drift means local playback is ahead of canonical -> slow down.
  const rawRate = driftSeconds > 0 ? 1 - delta : 1 + delta;
  return Math.round(rawRate * 1000) / 1000;
}

type MonotonicClockSample = {
  /** `serverTimeMs - monotonicNowMs` at sample receipt. */
  monotonicOffsetMs: number;
  roundTripMs: number;
};

/**
 * Monotonic clock estimator immune to OS wall-clock/NTP jumps.
 * Measures RTT exclusively using a monotonic clock (`performance.now()`),
 * rejects negative/excessive RTT outliers, takes the median of the lowest-RTT
 * samples, and smoothly slews offset adjustments after initial convergence.
 */
export class MonotonicClockEstimator {
  private samples: MonotonicClockSample[] = [];
  private currentMonotonicOffsetMs: number | null = null;

  reset(): void {
    this.samples = [];
    this.currentMonotonicOffsetMs = null;
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  recordSample(
    sentMonotonicMs: number,
    receivedMonotonicMs: number,
    serverSentAtMs: number,
  ): boolean {
    if (
      !Number.isFinite(sentMonotonicMs) ||
      !Number.isFinite(receivedMonotonicMs) ||
      !Number.isFinite(serverSentAtMs)
    ) {
      return false;
    }
    const roundTripMs = receivedMonotonicMs - sentMonotonicMs;
    if (roundTripMs < 0 || roundTripMs > MAX_CLOCK_SAMPLE_RTT_MS) {
      return false;
    }

    const estimatedServerAtReceiveMs = serverSentAtMs + roundTripMs / 2;
    const monotonicOffsetMs = estimatedServerAtReceiveMs - receivedMonotonicMs;
    this.samples = [
      ...this.samples,
      { monotonicOffsetMs, roundTripMs },
    ].slice(-CLOCK_SAMPLE_WINDOW_SIZE);

    const sortedByRtt = this.samples
      .slice()
      .sort((left, right) => left.roundTripMs - right.roundTripMs);
    const bestCount = Math.max(1, Math.ceil(sortedByRtt.length / 2));
    const bestOffsets = sortedByRtt
      .slice(0, bestCount)
      .map((sample) => sample.monotonicOffsetMs)
      .sort((a, b) => a - b);
    const mid = Math.floor(bestOffsets.length / 2);
    const targetOffset =
      bestOffsets.length % 2 === 1
        ? bestOffsets[mid]!
        : (bestOffsets[mid - 1]! + bestOffsets[mid]!) / 2;

    if (this.currentMonotonicOffsetMs === null || this.samples.length <= 2) {
      this.currentMonotonicOffsetMs = targetOffset;
    } else {
      // Slew-limit post-convergence updates so jitter doesn't step the timeline.
      const delta = targetOffset - this.currentMonotonicOffsetMs;
      const maxStep = Math.max(15, Math.abs(delta) * 0.35);
      this.currentMonotonicOffsetMs +=
        Math.sign(delta) * Math.min(Math.abs(delta), maxStep);
    }
    return true;
  }

  estimateServerNowMs(monotonicNowMs: number, fallbackWallNowMs = Date.now()): number {
    if (this.currentMonotonicOffsetMs === null) return fallbackWallNowMs;
    return monotonicNowMs + this.currentMonotonicOffsetMs;
  }

  /**
   * Returns `estimatedServerNowMs - wallNowMs` for compatibility with
   * wall-clock `Date.now() + offsetMs` calculations.
   */
  wallClockOffsetMs(monotonicNowMs: number, wallNowMs = Date.now()): number {
    if (this.currentMonotonicOffsetMs === null) return 0;
    return this.estimateServerNowMs(monotonicNowMs, wallNowMs) - wallNowMs;
  }
}
