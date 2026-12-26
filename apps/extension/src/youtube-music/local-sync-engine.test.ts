import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TabSyncTarget } from "@ytm-party/shared";
import { LocalPllSyncEngine } from "./local-sync-engine";

describe("LocalPllSyncEngine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    vi.stubGlobal("HTMLMediaElement", { HAVE_FUTURE_DATA: 3 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function createMedia(overrides: Partial<HTMLMediaElement> = {}) {
    return Object.assign(new EventTarget(), {
      currentTime: 10,
      paused: false,
      seeking: false,
      readyState: 3,
      playbackRate: 1,
      preservesPitch: true,
      isConnected: true,
      ...overrides,
    }) as unknown as HTMLMediaElement;
  }

  function guestTarget(overrides: Partial<TabSyncTarget> = {}): TabSyncTarget {
    return {
      active: true,
      role: "guest",
      syncStatus: "in_sync",
      playback: {
        track: { videoId: "song-1" },
        paused: false,
        positionSeconds: 10,
        effectiveAtMs: 10_000,
      },
      preparingPlaybackId: null,
      serverClockOffsetMs: 0,
      ...overrides,
    };
  }

  it("stays completely dormant with zero timers when inactive or paused", () => {
    const media = createMedia({ playbackRate: 1.04 });
    const onHardSyncNeeded = vi.fn();
    const engine = new LocalPllSyncEngine({
      findMedia: () => media,
      getVerifiedVideoId: () => "song-1",
      isSuppressed: () => false,
      isAdOrUnavailable: () => false,
      onHardSyncNeeded,
    });

    engine.setTarget(null);
    expect(vi.getTimerCount()).toBe(0);
    expect(media.playbackRate).toBe(1);

    engine.setTarget(
      guestTarget({
        playback: {
          track: { videoId: "song-1" },
          paused: true,
          positionSeconds: 10,
          effectiveAtMs: 10_000,
        },
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(onHardSyncNeeded).not.toHaveBeenCalled();
  });

  it("smoothly adjusts playbackRate inside the soft zone without resetting to 1 mid-convergence", () => {
    const media = createMedia({ currentTime: 9.6 }); // 400ms behind -> speed up
    const onHardSyncNeeded = vi.fn();
    const engine = new LocalPllSyncEngine({
      findMedia: () => media,
      getVerifiedVideoId: () => "song-1",
      isSuppressed: () => false,
      isAdOrUnavailable: () => false,
      onHardSyncNeeded,
    });

    engine.setTarget(guestTarget());
    expect(media.playbackRate).toBeGreaterThan(1);
    expect(media.playbackRate).toBeLessThanOrEqual(1.05);
    expect(onHardSyncNeeded).not.toHaveBeenCalled();

    // Converging smoothly inside deadband restores rate to 1.
    media.currentTime = 10.02;
    media.dispatchEvent(new Event("timeupdate"));
    expect(media.playbackRate).toBe(1);
    engine.destroy();
  });

  it("requests a hard sync when drift exceeds the soft PLL window and throttles retries", () => {
    const media = createMedia({ currentTime: 7.5 }); // 2.5s behind
    const onHardSyncNeeded = vi.fn();
    const engine = new LocalPllSyncEngine({
      findMedia: () => media,
      getVerifiedVideoId: () => "song-1",
      isSuppressed: () => false,
      isAdOrUnavailable: () => false,
      onHardSyncNeeded,
    });

    engine.setTarget(guestTarget());
    expect(onHardSyncNeeded).toHaveBeenCalledTimes(1);
    expect(media.playbackRate).toBe(1);

    // Cooldown prevents spamming hard sync on consecutive timeupdate events.
    media.dispatchEvent(new Event("timeupdate"));
    expect(onHardSyncNeeded).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_600);
    expect(onHardSyncNeeded).toHaveBeenCalledTimes(2);
    engine.destroy();
  });
});
