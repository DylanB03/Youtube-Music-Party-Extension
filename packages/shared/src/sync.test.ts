import { describe, expect, it } from "vitest";
import {
  MonotonicClockEstimator,
  computePllPlaybackRate,
  currentPlaybackPositionSeconds,
  estimateClockOffsetMs,
  isWithinPlaybackDrift,
  shouldCorrectDrift,
} from "./sync";

const playback = {
  track: { videoId: "track-a" },
  paused: false,
  positionSeconds: 10,
  effectiveAtMs: 1_000,
};

describe("playback synchronization", () => {
  it("advances a playing track from its effective timestamp and clamps to duration", () => {
    expect(currentPlaybackPositionSeconds(playback, 3_500)).toBe(12.5);
    expect(
      currentPlaybackPositionSeconds(
        {
          ...playback,
          track: { videoId: "track-a", durationSeconds: 12 },
        },
        10_000,
      ),
    ).toBe(12);
  });

  it("keeps paused playback fixed", () => {
    expect(
      currentPlaybackPositionSeconds(
        {
          ...playback,
          paused: true,
        },
        20_000,
      ),
    ).toBe(10);
  });

  it("checks playback drift against deadband and explicit tolerance", () => {
    expect(shouldCorrectDrift(12, playback, 3_000)).toBe(false);
    expect(shouldCorrectDrift(12.5, playback, 3_000)).toBe(true);
    expect(isWithinPlaybackDrift(12.4, playback, 3_000, 0.5)).toBe(true);
    expect(isWithinPlaybackDrift(12.6, playback, 3_000, 0.5)).toBe(false);
  });

  it("computes smooth PLL playback rates and requests hard seek above soft limit", () => {
    expect(computePllPlaybackRate(0.03)).toBe(1);
    expect(computePllPlaybackRate(-0.05)).toBe(1);
    expect(computePllPlaybackRate(0.3)).toBeCloseTo(0.964, 3);
    expect(computePllPlaybackRate(-0.3)).toBeCloseTo(1.036, 3);
    expect(computePllPlaybackRate(1.1)).toBe(0.95);
    expect(computePllPlaybackRate(-1.1)).toBe(1.05);
    expect(computePllPlaybackRate(1.5)).toBeNull();
    expect(computePllPlaybackRate(-2.0)).toBeNull();
  });

  it("estimates server clock offset using half the round trip", () => {
    expect(estimateClockOffsetMs(1_000, 1_200, 1_150)).toBe(50);
  });

  it("rejects negative/huge RTT outliers and resists jitter spikes via MonotonicClockEstimator", () => {
    const clock = new MonotonicClockEstimator();
    expect(clock.recordSample(200, 100, 5_000)).toBe(false);
    expect(clock.recordSample(100, 15_000, 5_000)).toBe(false);
    expect(clock.sampleCount).toBe(0);

    // True server time = monotonic + 10_000ms.
    expect(clock.recordSample(100, 140, 10_120)).toBe(true); // RTT 40ms -> offset 10_000
    expect(clock.recordSample(500, 540, 10_520)).toBe(true); // RTT 40ms -> offset 10_000
    // High-RTT asymmetric spike (RTT 600ms, skewed offset) should be ignored by lowest-RTT median.
    expect(clock.recordSample(1_000, 1_600, 11_100)).toBe(true);
    expect(clock.estimateServerNowMs(2_000)).toBe(12_000);
    // Wall-clock NTP jump should not distort serverNowMs!
    expect(clock.wallClockOffsetMs(2_000, 50_000)).toBe(-38_000);
  });
});
