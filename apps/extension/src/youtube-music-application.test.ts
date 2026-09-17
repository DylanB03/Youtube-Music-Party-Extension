import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyPlayback } from "./youtube-music-adapter";
import { waitForMedia } from "./youtube-music/navigation";
import { findMediaElement } from "./youtube-music/selectors";

vi.mock("./youtube-music/navigation", () => ({ loadTrack: vi.fn(async () => {}), waitForMedia: vi.fn() }));
vi.mock("./youtube-music/selectors", () => ({ findMediaElement: vi.fn() }));
vi.mock("./youtube-music/page-bridge", () => ({ pausePagePlayer: vi.fn(async () => {}) }));

describe("playback application cancellation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("HTMLMediaElement", { HAVE_FUTURE_DATA: 3 });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  function mediaFixture() {
    const media = Object.assign(new EventTarget(), {
      paused: true, readyState: 3, currentTime: 4, seeking: false, playbackRate: 1,
      pause: vi.fn(() => { media.paused = true; }),
      play: vi.fn(async () => { media.paused = false; }),
    });
    vi.mocked(waitForMedia).mockResolvedValue(media as unknown as HTMLMediaElement);
    vi.mocked(findMediaElement).mockReturnValue(media as unknown as HTMLMediaElement);
    return media;
  }

  it.each(["readiness", "seek", "scheduled start"])("cancels during %s without a later play or leaked waits", async (phase) => {
    const media = mediaFixture();
    if (phase === "readiness") media.readyState = 2;
    if (phase === "seek") media.seeking = true;
    const controller = new AbortController();
    const rejected = expect(applyPlayback({
      track: { videoId: "current" }, paused: false, positionSeconds: 0, effectiveAtMs: 11_000,
    }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await rejected;
    const positionAtCancellation = media.currentTime;
    media.readyState = 3;
    media.seeking = false;
    media.dispatchEvent(new Event("canplay"));
    media.dispatchEvent(new Event("seeked"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(media.play).not.toHaveBeenCalled();
    expect(media.currentTime).toBe(positionAtCancellation);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves already-playing, applied media alone", async () => {
    const media = mediaFixture();
    media.paused = false;
    const controller = new AbortController();
    await applyPlayback({ track: { videoId: "current" }, paused: false, positionSeconds: 4, effectiveAtMs: 10_000 }, controller.signal);
    controller.abort();
    expect(media.pause).not.toHaveBeenCalled();
    expect(media.play).not.toHaveBeenCalled();
    expect(media.paused).toBe(false);
  });
});
