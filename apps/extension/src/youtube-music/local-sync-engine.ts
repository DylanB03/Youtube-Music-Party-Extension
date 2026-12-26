import {
  computePllPlaybackRate,
  playbackDriftSeconds,
  type TabSyncTarget,
} from "@ytm-party/shared";

type LocalSyncDependencies = {
  findMedia: () => HTMLMediaElement | null;
  getVerifiedVideoId: () => string | null;
  isSuppressed: () => boolean;
  isAdOrUnavailable: () => boolean;
  onHardSyncNeeded: () => void;
  now?: () => number;
};

const HARD_SYNC_COOLDOWN_MS = 1_500;
const FALLBACK_TICK_INTERVAL_MS = 500;

/**
 * In-tab continuous PI/PLL playback synchronizer.
 *
 * Runs directly against the YouTube Music `<video>` element on native
 * `timeupdate` (~250ms) + a lightweight fallback interval ONLY while the tab
 * is actively participating in a playing room. Completely dormant when idle or
 * paused—eliminating background Service Worker IPC polling and audible
 * 1-second playbackRate reset clicks.
 */
export class LocalPllSyncEngine {
  private target: TabSyncTarget | null = null;
  private boundMedia: HTMLMediaElement | null = null;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  private lastHardSyncAtMs = 0;

  constructor(private readonly deps: LocalSyncDependencies) {}

  setTarget(target: TabSyncTarget | null): void {
    this.target = target;
    if (!this.shouldRun()) {
      this.stopLoop();
      this.restoreNormalRate();
      return;
    }
    this.startLoop();
    this.tick();
  }

  destroy(): void {
    this.target = null;
    this.stopLoop();
    this.restoreNormalRate();
  }

  tick(): void {
    if (!this.shouldRun()) {
      this.stopLoop();
      this.restoreNormalRate();
      return;
    }

    const target = this.target!;
    const canonical = target.playback!;
    const media = this.deps.findMedia();
    if (!media || media.isConnected === false) return;
    this.bindMedia(media);

    if (this.deps.isSuppressed() || this.deps.isAdOrUnavailable()) {
      this.restoreNormalRate(media);
      return;
    }

    // Do not try to drift-correct before a scheduled future start fires.
    const serverNowMs = (this.deps.now ?? Date.now)() + target.serverClockOffsetMs;
    if (canonical.effectiveAtMs > serverNowMs) {
      return;
    }

    const currentVideoId = this.deps.getVerifiedVideoId();
    if (currentVideoId && currentVideoId !== canonical.track!.videoId) {
      this.restoreNormalRate(media);
      this.requestHardSync();
      return;
    }

    if (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || media.seeking) {
      this.restoreNormalRate(media);
      return;
    }

    if (media.paused !== canonical.paused) {
      this.restoreNormalRate(media);
      this.requestHardSync();
      return;
    }

    const driftSeconds = playbackDriftSeconds(
      media.currentTime,
      canonical,
      serverNowMs,
    );
    const nextRate = computePllPlaybackRate(driftSeconds);
    if (nextRate === null) {
      this.restoreNormalRate(media);
      this.requestHardSync();
      return;
    }

    if (Math.abs(media.playbackRate - nextRate) >= 0.005) {
      media.preservesPitch = true;
      media.playbackRate = nextRate;
    }
  }

  private shouldRun(): boolean {
    const t = this.target;
    if (!t || !t.active) return false;
    // Hosts author playback; guests continuously lock to canonical timeline.
    if (t.role !== "guest") return false;
    if (t.syncStatus !== "in_sync") return false;
    if (!t.playback?.track || t.playback.paused) return false;
    return true;
  }

  private startLoop(): void {
    const media = this.deps.findMedia();
    if (media) this.bindMedia(media);
    if (!this.fallbackTimer) {
      this.fallbackTimer = setInterval(() => this.tick(), FALLBACK_TICK_INTERVAL_MS);
    }
  }

  private stopLoop(): void {
    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    this.unbindMedia();
  }

  private bindMedia(media: HTMLMediaElement): void {
    if (this.boundMedia === media) return;
    this.unbindMedia();
    this.boundMedia = media;
    media.addEventListener("timeupdate", this.onTimeUpdate);
  }

  private unbindMedia(): void {
    if (!this.boundMedia) return;
    this.boundMedia.removeEventListener("timeupdate", this.onTimeUpdate);
    this.boundMedia = null;
  }

  private readonly onTimeUpdate = () => {
    this.tick();
  };

  private restoreNormalRate(media = this.deps.findMedia()): void {
    if (media && Math.abs(media.playbackRate - 1) > 0.001) {
      media.playbackRate = 1;
    }
  }

  private requestHardSync(): void {
    const nowMs = (this.deps.now ?? Date.now)();
    if (nowMs - this.lastHardSyncAtMs < HARD_SYNC_COOLDOWN_MS) return;
    this.lastHardSyncAtMs = nowMs;
    this.deps.onHardSyncNeeded();
  }
}
