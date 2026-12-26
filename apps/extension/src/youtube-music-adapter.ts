import type {
  LocalPlaybackEvent,
  LocalPlaybackState,
  PartyPlaybackState,
  Track,
} from "@ytm-party/shared";
import {
  currentPlaybackPositionSeconds,
  DRIFT_IGNORE_SECONDS,
} from "@ytm-party/shared";
import type { PlaybackApplicationResult } from "./playback-application";
import { delay } from "./youtube-music/cancellation";
import { loadTrack, waitForMedia } from "./youtube-music/navigation";
import {
  ensureMediaPlaying,
  shouldPauseForPlaybackApplication,
} from "./youtube-music/media-control";
import {
  getPagePlayerTrack,
  pausePagePlayer,
} from "./youtube-music/page-bridge";
import {
  PlaybackEndStallDetector,
  PlaybackTransitionDetector,
  isMidTrackSeek,
  isNearTrackEnd,
} from "./youtube-music/playback-transition";
import {
  findMediaElement,
  inspectSelectorCoverage,
  readCurrentTrack,
  readPlaybackState,
} from "./youtube-music/selectors";

type Listener = (event: LocalPlaybackEvent) => void;

let lastInterruption: LocalPlaybackState["interruption"];
let suppressLocalEventsUntilMs = 0;
let activePlaybackApplications = 0;
let lastPagePlayerTrack: Track | null = null;
let playbackRateResetTimer: number | null = null;

const MEDIA_READY_TIMEOUT_MS = 8_000;
const MEDIA_SEEK_TIMEOUT_MS = 2_000;
const MAX_SCHEDULED_START_DELAY_MS = 15_000;

export function getLastVerifiedVideoId(): string | null {
  return lastPagePlayerTrack?.videoId ?? null;
}

export function isLocalEventSuppressed(): boolean {
  return shouldSuppressLocalEvents();
}

export async function applyPlayback(
  playback: PartyPlaybackState,
  signal?: AbortSignal,
): Promise<PlaybackApplicationResult> {
  signal?.throwIfAborted();
  activePlaybackApplications += 1;
  suppressLocalEventsUntilMs = Date.now() + 2_500;

  try {
    resetPlaybackRate();
    if (!playback.track) {
      await pauseLocalPlayback(signal);
      return "applied";
    }

    await loadTrack(playback.track.videoId, signal);

    let media = await waitForMedia(signal);
    signal?.throwIfAborted();
    if (shouldPauseForPlaybackApplication(playback)) {
      media.pause();
    }
    await waitForPlayableMedia(media, signal);
    await seekMedia(
      media,
      currentPlaybackPositionSeconds(playback, Date.now()),
      signal,
    );
    if (playback.paused) {
      return "applied";
    }

    const rawStartDelayMs = playback.effectiveAtMs - Date.now();
    if (rawStartDelayMs > 0) {
      await delay(
        Math.min(rawStartDelayMs, MAX_SCHEDULED_START_DELAY_MS),
        signal,
      );
    }
    if (media.isConnected === false) {
      media = await waitForMedia(signal);
    }
    if (Date.now() - playback.effectiveAtMs > DRIFT_IGNORE_SECONDS * 1_000) {
      await seekMedia(
        media,
        currentPlaybackPositionSeconds(playback, Date.now()),
        signal,
      );
    }
    await ensureMediaPlaying(media, undefined, signal);
    return "applied";
  } finally {
    activePlaybackApplications = Math.max(0, activePlaybackApplications - 1);
    suppressLocalEventsUntilMs = Date.now() + 750;
  }
}

export async function adjustPlaybackRate(
  playbackRate: number,
  durationMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const media = await waitForMedia(signal);
  signal?.throwIfAborted();
  if (playbackRateResetTimer !== null) {
    window.clearTimeout(playbackRateResetTimer);
    playbackRateResetTimer = null;
  }
  const safeRate = Math.max(0.9, Math.min(1.1, playbackRate));
  media.preservesPitch = true;
  if (Math.abs(media.playbackRate - safeRate) > 0.001) {
    media.playbackRate = safeRate;
  }
  if (safeRate === 1 || durationMs <= 0) return;

  playbackRateResetTimer = window.setTimeout(() => {
    playbackRateResetTimer = null;
    const activeMedia = findMediaElement();
    if (activeMedia) activeMedia.playbackRate = 1;
  }, Math.max(100, durationMs));
}

export function observePlayback(listener: Listener): () => void {
  let observedMedia: HTMLMediaElement | null = null;
  let removeMediaListeners: (() => void) | null = null;
  let lastProgressAtMs = 0;
  let nearNaturalEndLatch = false;
  let pollInFlight = false;
  const transitions = new PlaybackTransitionDetector();
  const endStalls = new PlaybackEndStallDetector();

  const emit = (type: LocalPlaybackEvent["type"]) => {
    if (shouldSuppressLocalEvents()) return;
    listener({
      type,
      playback: readPlaybackState(lastPagePlayerTrack),
    } as LocalPlaybackEvent);
  };

  const bindMedia = (media: HTMLMediaElement) => {
    const onPlay = () => emit("local.play");
    const onPause = () => emit("local.pause");
    const latchNearEnd = () => {
      if (typeof media.readyState === "number" && media.readyState < 1) return;
      const playback = readPlaybackState(lastPagePlayerTrack);
      if (isNearTrackEnd(playback)) nearNaturalEndLatch = true;
    };
    const onSeek = () => {
      const playback = readPlaybackState(lastPagePlayerTrack);
      if (isMidTrackSeek(playback)) {
        nearNaturalEndLatch = false;
        transitions.observe(playback);
      } else {
        latchNearEnd();
      }
      emit("local.seek");
    };
    const onEnded = () => {
      const playback = readPlaybackState(lastPagePlayerTrack);
      transitions.recordEnded(playback);
      endStalls.observe(playback, Date.now(), true);
      if (!shouldSuppressLocalEvents()) {
        listener({ type: "local.ended", playback });
      }
    };
    const onWaiting = () => emit("local.buffering");
    const onError = () => emit("local.interruption");
    const onTimeUpdate = () => {
      latchNearEnd();
      if (Date.now() - lastProgressAtMs < 2_000) return;
      lastProgressAtMs = Date.now();
      emit("local.progress");
    };

    media.addEventListener("play", onPlay);
    media.addEventListener("pause", onPause);
    media.addEventListener("seeking", latchNearEnd);
    media.addEventListener("seeked", onSeek);
    media.addEventListener("ended", onEnded);
    media.addEventListener("waiting", onWaiting);
    media.addEventListener("error", onError);
    media.addEventListener("timeupdate", onTimeUpdate);

    removeMediaListeners = () => {
      media.removeEventListener("play", onPlay);
      media.removeEventListener("pause", onPause);
      media.removeEventListener("seeking", latchNearEnd);
      media.removeEventListener("seeked", onSeek);
      media.removeEventListener("ended", onEnded);
      media.removeEventListener("waiting", onWaiting);
      media.removeEventListener("error", onError);
      media.removeEventListener("timeupdate", onTimeUpdate);
    };
  };

  const pollPlayback = async () => {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      const pagePlayerTrack = await getPagePlayerTrack();
      if (pagePlayerTrack) {
        lastPagePlayerTrack = pagePlayerTrack;
      } else if (
        typeof location !== "undefined" &&
        !new URL(location.href).searchParams.get("v")
      ) {
        lastPagePlayerTrack = null;
      }

      const media = findMediaElement();
      if (media && media !== observedMedia) {
        removeMediaListeners?.();
        observedMedia = media;
        bindMedia(media);
      }

      const playback = readPlaybackState(lastPagePlayerTrack);
      if (
        !shouldSuppressLocalEvents() &&
        endStalls.observe(playback, Date.now(), media?.ended ?? false)
      ) {
        transitions.recordEnded(playback);
        listener({ type: "local.ended", playback });
      }
      const transition = transitions.observe(playback);
      if (
        transition === "ended" ||
        (transition === "track_changed" && nearNaturalEndLatch)
      ) {
        nearNaturalEndLatch = false;
        emit("local.ended");
      } else if (transition === "track_changed") {
        emit("local.track_changed");
      }
      if (playback.interruption && playback.interruption !== lastInterruption) {
        emit("local.interruption");
      }
      lastInterruption = playback.interruption;
    } catch {
      // The page bridge can be unavailable briefly while YouTube Music boots.
    } finally {
      pollInFlight = false;
    }
  };

  const interval = window.setInterval(() => {
    void pollPlayback();
  }, 500);
  void pollPlayback();

  return () => {
    removeMediaListeners?.();
    window.clearInterval(interval);
  };
}

export function getAdapterDiagnostics(
  selectedTrack: Track | null = null,
): Record<string, unknown> {
  const media = findMediaElement();
  return {
    href: location.href,
    currentTrack: readCurrentTrack(lastPagePlayerTrack),
    pagePlayerVideoId: lastPagePlayerTrack?.videoId ?? null,
    lastContextTrack: selectedTrack,
    playback: readPlaybackState(lastPagePlayerTrack),
    mediaReadyState: media?.readyState ?? null,
    mediaNetworkState: media?.networkState ?? null,
    playbackRate: media?.playbackRate ?? null,
    suppressingLocalEvents: shouldSuppressLocalEvents(),
    activePlaybackApplications,
    lastInterruption,
    selectorCoverage: inspectSelectorCoverage(),
  };
}

export async function getPlaybackState(): Promise<LocalPlaybackState> {
  try {
    const pagePlayerTrack = await getPagePlayerTrack();
    if (pagePlayerTrack) {
      lastPagePlayerTrack = pagePlayerTrack;
    } else if (
      typeof location !== "undefined" &&
      !new URL(location.href).searchParams.get("v")
    ) {
      lastPagePlayerTrack = null;
    }
  } catch {
    // Fall back to the URL until the page-owned player API is ready.
  }
  return readPlaybackState(lastPagePlayerTrack);
}

function shouldSuppressLocalEvents(): boolean {
  return activePlaybackApplications > 0 || Date.now() < suppressLocalEventsUntilMs;
}

function resetPlaybackRate(): void {
  if (playbackRateResetTimer !== null) {
    window.clearTimeout(playbackRateResetTimer);
    playbackRateResetTimer = null;
  }
  const media = findMediaElement();
  if (media && media.playbackRate !== 1) media.playbackRate = 1;
}

async function waitForPlayableMedia(
  media: HTMLMediaElement,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      window.clearInterval(poll);
      window.clearTimeout(timeout);
      media.removeEventListener("canplay", onCanPlay);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const checkReadyState = () => {
      if (media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) finish();
    };
    const onCanPlay = () => finish();
    const onAbort = () => finish(signal!.reason);
    const poll = window.setInterval(checkReadyState, 50);
    const timeout = window.setTimeout(() => {
      finish(new Error("Timed out waiting for media canplay."));
    }, MEDIA_READY_TIMEOUT_MS);
    media.addEventListener("canplay", onCanPlay, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    checkReadyState();
  });
}

async function seekMedia(
  media: HTMLMediaElement,
  positionSeconds: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const maxDuration =
    Number.isFinite(media.duration) && media.duration > 0
      ? Math.max(0, media.duration - 0.1)
      : Number.POSITIVE_INFINITY;
  const target = Math.min(Math.max(0, positionSeconds), maxDuration);
  if (Math.abs(media.currentTime - target) <= 0.02 && !media.seeking) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      media.removeEventListener("seeked", onSeeked);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onSeeked = () => finish();
    const onAbort = () => finish(signal!.reason);
    const timeout = window.setTimeout(() => {
      finish(new Error("Timed out waiting for media seeked."));
    }, MEDIA_SEEK_TIMEOUT_MS);
    media.addEventListener("seeked", onSeeked, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    media.currentTime = target;
    queueMicrotask(() => {
      if (!media.seeking && Math.abs(media.currentTime - target) <= 0.02) {
        finish();
      }
    });
  });
}

async function pauseLocalPlayback(signal?: AbortSignal): Promise<void> {
  try {
    await pausePagePlayer(signal);
  } catch {
    signal?.throwIfAborted();
    findMediaElement()?.pause();
  }
}
