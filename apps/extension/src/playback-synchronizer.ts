import {
  computePllPlaybackRate,
  DRIFT_APPLY_TOLERANCE_SECONDS,
  isWithinPlaybackDrift,
  playbackDriftSeconds,
  type LocalPlaybackEvent,
  type LocalPlaybackState,
  type PartyPlaybackState,
} from "@ytm-party/shared";
import {
  canonicalPlaybackNeedsApplication,
  decideGuestPlaybackAction,
  playbackKey,
} from "./playback-policy";
import type { PlaybackApplicationResult } from "./playback-application";
import type { ActiveSession } from "./session-types";

type PlaybackTabPort = {
  getPlayback(tabId?: number): Promise<LocalPlaybackState>;
  applyPlayback(
    playback: PartyPlaybackState,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<PlaybackApplicationResult>;
  adjustPlaybackRate(
    playbackRate: number,
    durationMs: number,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<void>;
};

export type PlaybackSyncResult =
  | "applied"
  | "unchanged"
  | "correcting"
  | "deferred"
  | "navigating"
  | "autoplay_blocked"
  | "out_of_sync"
  | "track_unavailable";

export class PlaybackSynchronizer {
  private generation = 0;
  private cancellation = new AbortController();
  private readonly pendingWork = new Set<Promise<unknown>>();
  private applicationInFlight: {
    session: ActiveSession;
    key: string;
    promise: Promise<PlaybackSyncResult>;
  } | null = null;

  constructor(private readonly tabs: PlaybackTabPort) {}

  reset(): Promise<void> {
    this.generation += 1;
    this.cancellation.abort();
    this.cancellation = new AbortController();
    return Promise.allSettled([...this.pendingWork]).then(() => undefined);
  }

  decideGuestAction(
    event: LocalPlaybackEvent,
    session: ActiveSession,
  ): ReturnType<typeof decideGuestPlaybackAction> {
    const playback = session.state?.playback;
    if (!playback) return "ignore";
    const nowMs = Date.now() + session.client.clockOffsetMs;
    return decideGuestPlaybackAction(event, playback, nowMs);
  }

  async reconcile(
    session: ActiveSession,
    tabId?: number,
  ): Promise<PlaybackSyncResult> {
    const canonical = session.state?.playback;
    if (!canonical) return "unchanged";
    if (this.applicationInFlight) return this.apply(session, tabId);
    const generation = this.generation;
    const signal = this.cancellation.signal;
    let local: LocalPlaybackState;
    try {
      local = await this.tabs.getPlayback(tabId);
    } catch {
      return "track_unavailable";
    }
    if (generation !== this.generation) return "deferred";
    if (playbackKey(canonical) !== playbackKey(session.state!.playback)) {
      return this.reconcile(session, tabId);
    }
    if (this.applicationInFlight) return this.apply(session, tabId);
    if (local.interruption === "advertisement") return "deferred";
    if (local.interruption === "unavailable") return "track_unavailable";
    if (
      canonical.track &&
      local.track?.videoId === canonical.track.videoId &&
      local.buffering
    ) {
      return "deferred";
    }
    if (!canonical.track) {
      if (!local.track || local.paused) return "unchanged";
      return this.apply(session, tabId);
    }
    const nowMs = Date.now() + session.client.clockOffsetMs;
    if (!canonicalPlaybackNeedsApplication(local, canonical, nowMs)) {
      if (local.playbackRate && Math.abs(local.playbackRate - 1) > 0.001) {
        return this.adjustRate(1, 0, tabId, signal);
      }
      return "unchanged";
    }
    if (
      canonical.track &&
      local.track?.videoId === canonical.track.videoId &&
      !canonical.paused &&
      !local.paused &&
      !local.buffering &&
      !local.interruption
    ) {
      const driftSeconds = playbackDriftSeconds(
        local.positionSeconds,
        canonical,
        nowMs,
      );
      const playbackRate = computePllPlaybackRate(driftSeconds);
      if (playbackRate !== null) {
        if (playbackRate === 1) {
          return local.playbackRate && Math.abs(local.playbackRate - 1) > 0.001
            ? this.adjustRate(1, 0, tabId, signal)
            : "unchanged";
        }
        const rateDelta = Math.abs(playbackRate - 1);
        const durationMs = Math.max(
          400,
          Math.min(5_000, ((Math.abs(driftSeconds) - 0.03) / rateDelta) * 1_000),
        );
        return this.adjustRate(playbackRate, durationMs, tabId, signal);
      }
    }
    return this.apply(session, tabId);
  }

  async apply(session: ActiveSession, tabId?: number): Promise<PlaybackSyncResult> {
    const canonical = session.state?.playback;
    if (!canonical) return "applied";
    const key = `${tabId ?? "default"}:${playbackKey(canonical)}`;
    const generation = this.generation;
    const inFlight = this.applicationInFlight;
    if (inFlight) {
      const result = await inFlight.promise;
      if (generation !== this.generation) return "deferred";
      if (
        inFlight.session === session &&
        inFlight.key === key &&
        playbackKey(canonical) === playbackKey(session.state!.playback)
      ) {
        return result;
      }
      return this.apply(session, tabId);
    }

    const promise = this.applyCanonical(
      canonical,
      session.client.clockOffsetMs,
      generation,
      tabId,
      this.cancellation.signal,
    );
    this.applicationInFlight = { session, key, promise };
    let result: PlaybackSyncResult;
    try {
      result = await promise;
    } finally {
      if (this.applicationInFlight?.promise === promise) {
        this.applicationInFlight = null;
      }
    }
    if (generation !== this.generation) return "deferred";
    if (playbackKey(canonical) !== playbackKey(session.state!.playback)) {
      return this.apply(session, tabId);
    }
    return result;
  }

  private async applyCanonical(
    canonical: PartyPlaybackState,
    clockOffsetMs: number,
    generation: number,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<PlaybackSyncResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const playback: PartyPlaybackState = {
        ...canonical,
        effectiveAtMs: canonical.effectiveAtMs - clockOffsetMs,
      };
      let applicationResult: PlaybackApplicationResult | null = null;
      let applicationError: Error | null = null;
      try {
        applicationResult = await this.trackWork(
          this.tabs.applyPlayback(playback, tabId, signal),
        );
      } catch (caught) {
        applicationError = caught instanceof Error ? caught : null;
      }
      if (generation !== this.generation) return "deferred";

      if (applicationError?.name === "AdvertisementActiveError") {
        return "deferred";
      }

      let local: LocalPlaybackState | null = null;
      try {
        local = await this.tabs.getPlayback(tabId);
      } catch {
        // Verification failure is handled as an unavailable track below.
      }
      if (generation !== this.generation) return "deferred";

      if (local && this.matchesAppliedPlayback(local, playback)) return "applied";
      if (
        applicationError?.name === "AutoplayBlockedError" ||
        applicationError?.message?.includes("blocked automatic playback")
      ) {
        return "autoplay_blocked";
      }
      if (applicationResult === "navigating") return "navigating";
      if (local?.interruption === "advertisement") return "deferred";
      if (local?.interruption === "unavailable") return "track_unavailable";

      const correctTrack = playback.track
        ? local?.track?.videoId === playback.track.videoId
        : local?.paused === true;
      if (correctTrack && local?.buffering) return "deferred";
      if (attempt === 0 && correctTrack) continue;
      return correctTrack ? "out_of_sync" : "track_unavailable";
    }

    return "out_of_sync";
  }

  private matchesAppliedPlayback(
    local: LocalPlaybackState,
    applied: PartyPlaybackState,
  ): boolean {
    if (!applied.track) return local.paused;
    if (local.buffering || local.interruption) return false;
    if (local.track?.videoId !== applied.track.videoId) return false;
    if (local.paused !== applied.paused) return false;
    return isWithinPlaybackDrift(
      local.positionSeconds,
      applied,
      Date.now(),
      DRIFT_APPLY_TOLERANCE_SECONDS,
    );
  }

  private trackWork<T>(promise: Promise<T>): Promise<T> {
    this.pendingWork.add(promise);
    const remove = () => {
      this.pendingWork.delete(promise);
    };
    void promise.then(remove, remove);
    return promise;
  }

  private async adjustRate(
    rate: number,
    durationMs: number,
    tabId: number | undefined,
    signal: AbortSignal,
  ): Promise<PlaybackSyncResult> {
    try {
      await this.trackWork(
        this.tabs.adjustPlaybackRate(rate, durationMs, tabId, signal),
      );
      return signal.aborted ? "deferred" : "correcting";
    } catch {
      return signal.aborted ? "deferred" : "track_unavailable";
    }
  }
}
