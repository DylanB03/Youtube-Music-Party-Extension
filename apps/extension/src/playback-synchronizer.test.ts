import { describe, expect, it, vi } from "vitest";
import type {
  LocalPlaybackState,
  PartyPlaybackState,
  PartyRoomState,
} from "@ytm-party/shared";
import { currentPlaybackPositionSeconds } from "@ytm-party/shared";
import { PlaybackSynchronizer } from "./playback-synchronizer";
import type { ActiveSession } from "./session-types";

class VerificationTabs {
  applyCount = 0;
  rateAdjustments: Array<{ playbackRate: number; durationMs: number }> = [];
  throwAfterApply = false;
  acceptPlayback = true;
  positionOffsetSeconds = 0;
  applyDelayMs = 0;
  local: LocalPlaybackState = {
    track: { videoId: "wrong-track" },
    paused: false,
    positionSeconds: 0,
    buffering: false,
  };

  async getPlayback(): Promise<LocalPlaybackState> {
    return this.local;
  }

  async applyPlayback(playback: PartyPlaybackState): Promise<"applied"> {
    this.applyCount += 1;
    if (this.applyDelayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, this.applyDelayMs);
      });
    }
    if (this.acceptPlayback) {
      this.local = {
        track: playback.track,
        paused: playback.paused,
        positionSeconds:
          currentPlaybackPositionSeconds(playback, Date.now()) +
          this.positionOffsetSeconds,
        buffering: false,
      };
    }
    if (this.throwAfterApply) throw new Error("Late page error");
    return "applied";
  }

  async adjustPlaybackRate(
    playbackRate: number,
    durationMs: number,
  ): Promise<void> {
    this.rateAdjustments.push({ playbackRate, durationMs });
    this.local = { ...this.local, playbackRate };
  }
}

function activeSession(playback: PartyPlaybackState): ActiveSession {
  const state: PartyRoomState = {
    roomId: "room",
    revision: 1,
    hostParticipantId: "host",
    inviteCode: "ABC123",
    permissions: {
      guestsCanSkip: true,
      guestsCanAddToQueue: true,
      guestsCanRemoveFromQueue: false,
    },
    playback,
    queue: [],
    participants: [],
  };
  return {
    roomId: "room",
    participantId: "host",
    participantToken: "token",
    displayName: "Host",
    localSyncStatus: "navigating",
    resumeSyncStatus: "in_sync",
    state,
    client: { clockOffsetMs: 0 } as ActiveSession["client"],
  };
}

function canonicalPlayback(): PartyPlaybackState {
  return {
    track: { videoId: "canonical-track" },
    paused: false,
    positionSeconds: 0,
    effectiveAtMs: Date.now(),
  };
}

describe("PlaybackSynchronizer application verification", () => {
  it("does not supersede an application with a rate correction based on an older read", async () => {
    const tabs = new VerificationTabs();
    const session = activeSession(canonicalPlayback());
    let releaseRead!: (value: LocalPlaybackState) => void;
    vi.spyOn(tabs, "getPlayback").mockImplementationOnce(() => new Promise((resolve) => { releaseRead = resolve; }));
    let releaseApply!: () => void;
    const originalApply = tabs.applyPlayback.bind(tabs);
    vi.spyOn(tabs, "applyPlayback").mockImplementationOnce(async (playback) => {
      await new Promise<void>((resolve) => { releaseApply = resolve; });
      return originalApply(playback);
    });
    const synchronizer = new PlaybackSynchronizer(tabs);
    const reconciling = synchronizer.reconcile(session);
    const applying = synchronizer.apply(session);
    releaseRead({ track: session.state!.playback.track, positionSeconds: 0.3, paused: false, buffering: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(tabs.rateAdjustments).toEqual([]);
    releaseApply();
    expect(await applying).toBe("applied");
    expect(await reconciling).toBe("applied");
  });

  it("aborts the dispatched command and drains it before reset completes", async () => {
    const tabs = new VerificationTabs();
    let signalSeen: AbortSignal | undefined;
    let acknowledge!: () => void;
    vi.spyOn(tabs, "applyPlayback").mockImplementation((_playback, ...args: unknown[]) => {
      signalSeen = args[1] as AbortSignal;
      return new Promise<"applied">((_resolve, reject) => {
        signalSeen!.addEventListener("abort", () => { acknowledge = () => reject(signalSeen!.reason); }, { once: true });
      });
    });
    const synchronizer = new PlaybackSynchronizer(tabs);
    const applying = synchronizer.apply(activeSession(canonicalPlayback()), 7);
    const resetting = synchronizer.reset();
    expect(signalSeen!.aborted).toBe(true);
    let drained = false;
    void resetting.then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    acknowledge();
    await resetting;
    expect(await applying).toBe("deferred");
    expect(tabs.local.track?.videoId).toBe("wrong-track");
  });

  it("does not retry an old-room command after the session is reset", async () => {
    const tabs = new VerificationTabs();
    tabs.positionOffsetSeconds = 1;
    const originalApply = tabs.applyPlayback.bind(tabs);
    let release!: () => void;
    vi.spyOn(tabs, "applyPlayback").mockImplementationOnce(async (playback) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return originalApply(playback);
    });
    const synchronizer = new PlaybackSynchronizer(tabs);
    const applying = synchronizer.apply(activeSession(canonicalPlayback()));
    synchronizer.reset();
    release();
    expect(await applying).toBe("deferred");
    expect(tabs.applyCount).toBe(1);
  });

  it("waits for same-track buffering without restarting the player", async () => {
    const tabs = new VerificationTabs();
    const canonical = canonicalPlayback();
    tabs.local = { ...tabs.local, track: canonical.track, paused: true, buffering: true };
    const synchronizer = new PlaybackSynchronizer(tabs);

    expect(await synchronizer.reconcile(activeSession(canonical))).toBe("deferred");
    expect(tabs.applyCount).toBe(0);
  });

  it("does not verify buffered or interrupted media as prepared playback", async () => {
    const canonical = { ...canonicalPlayback(), paused: true };
    for (const interruption of [undefined, "advertisement"] as const) {
      const tabs = new VerificationTabs();
      tabs.acceptPlayback = false;
      tabs.local = {
        track: canonical.track, paused: true, positionSeconds: 0,
        buffering: true, interruption,
      };
      const synchronizer = new PlaybackSynchronizer(tabs);
      expect(await synchronizer.apply(activeSession(canonical))).toBe("deferred");
      expect(tabs.applyCount).toBe(1);
    }
  });

  it("finishes a join against the latest track if the room changes during loading", async () => {
    const tabs = new VerificationTabs();
    const originalApply = tabs.applyPlayback.bind(tabs);
    let release!: () => void;
    vi.spyOn(tabs, "applyPlayback").mockImplementationOnce(async (playback) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return originalApply(playback);
    });
    const session = activeSession(canonicalPlayback());
    const synchronizer = new PlaybackSynchronizer(tabs);
    const joining = synchronizer.apply(session);
    session.state!.playback = { ...canonicalPlayback(), track: { videoId: "new-track" } };
    release();

    expect(await joining).toBe("applied");
    expect(tabs.local.track?.videoId).toBe("new-track");
  });

  it("reports applied only after reading back matching playback", async () => {
    const tabs = new VerificationTabs();
    const synchronizer = new PlaybackSynchronizer(tabs);

    await expect(synchronizer.apply(activeSession(canonicalPlayback()))).resolves.toBe(
      "applied",
    );
    expect(tabs.local.track?.videoId).toBe("canonical-track");
  });

  it("accepts a command that throws after YouTube Music loaded the track", async () => {
    const tabs = new VerificationTabs();
    tabs.throwAfterApply = true;
    const synchronizer = new PlaybackSynchronizer(tabs);

    await expect(synchronizer.apply(activeSession(canonicalPlayback()))).resolves.toBe(
      "applied",
    );
    expect(tabs.applyCount).toBe(1);
  });

  it("rejects an unverified command that leaves the wrong track playing", async () => {
    const tabs = new VerificationTabs();
    tabs.acceptPlayback = false;
    const synchronizer = new PlaybackSynchronizer(tabs);

    await expect(synchronizer.apply(activeSession(canonicalPlayback()))).resolves.toBe(
      "track_unavailable",
    );
    expect(tabs.local.track?.videoId).toBe("wrong-track");
  });

  it("rejects a correction that lands on the right track but remains audibly off", async () => {
    const tabs = new VerificationTabs();
    tabs.positionOffsetSeconds = 1;
    const synchronizer = new PlaybackSynchronizer(tabs);

    await expect(synchronizer.apply(activeSession(canonicalPlayback()))).resolves.toBe(
      "out_of_sync",
    );
    expect(tabs.applyCount).toBe(2);
    expect(tabs.local.track?.videoId).toBe("canonical-track");
  });

  it("keeps the room time anchor while a slow player loads", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      const tabs = new VerificationTabs();
      tabs.applyDelayMs = 1_000;
      const synchronizer = new PlaybackSynchronizer(tabs);
      const application = synchronizer.apply(activeSession(canonicalPlayback()));

      await vi.advanceTimersByTimeAsync(1_000);

      await expect(application).resolves.toBe("applied");
      expect(tabs.applyCount).toBe(1);
      expect(tabs.local.positionSeconds).toBeCloseTo(1, 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a temporary rate correction for moderate drift", async () => {
    const canonical = canonicalPlayback();
    const tabs = new VerificationTabs();
    tabs.local = {
      track: canonical.track,
      paused: false,
      positionSeconds: 0.2,
      playbackRate: 1,
      buffering: false,
    };
    const synchronizer = new PlaybackSynchronizer(tabs);

    await expect(
      synchronizer.reconcile(activeSession(canonical)),
    ).resolves.toBe("correcting");
    expect(tabs.applyCount).toBe(0);
    expect(tabs.rateAdjustments[0]?.playbackRate).toBeLessThan(1);
  });
});
