import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdvertisementActiveError, loadTrack } from "./navigation";
import { findMediaElement, isAdShowing } from "./selectors";
import { getPagePlayerVideoId } from "./page-bridge";

vi.mock("./selectors", () => ({
  findMediaElement: vi.fn(),
  isAdShowing: vi.fn(),
}));
vi.mock("./page-bridge", () => ({
  getPagePlayerVideoId: vi.fn(),
}));

describe("party track navigation", () => {
  let playerId: string | null;
  let documentEvents: EventTarget;
  let appTarget: EventTarget | null;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      setTimeout,
      clearTimeout,
    }));
    vi.stubGlobal("location", {
      href: "https://music.youtube.com/watch?v=current",
      origin: "https://music.youtube.com",
    });
    vi.stubGlobal("HTMLMediaElement", { NETWORK_LOADING: 2 });
    documentEvents = new EventTarget();
    appTarget = null;
    vi.stubGlobal(
      "document",
      Object.assign(documentEvents, {
        querySelector: (selector: string) =>
          selector === "ytmusic-app" ? appTarget : null,
      }),
    );
    playerId = "current";
    vi.mocked(getPagePlayerVideoId).mockImplementation(async () => playerId);
    vi.mocked(findMediaElement).mockReturnValue({ readyState: 4 } as HTMLMediaElement);
    vi.mocked(isAdShowing).mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function onNavigation(
    accept: (event: Event) => void = () => {
      playerId = "next";
    },
    target: EventTarget = documentEvents,
  ) {
    const listener = vi.fn(accept);
    target.addEventListener("yt-navigate", listener);
    return listener;
  }

  it("dispatches yt-navigate directly on ytmusic-app when present", async () => {
    appTarget = new EventTarget();
    const navigation = onNavigation(undefined, appTarget);
    const loading = loadTrack("next");
    await vi.advanceTimersByTimeAsync(1_000);
    await loading;
    expect(navigation).toHaveBeenCalledTimes(1);
    const event = navigation.mock.calls[0]?.[0] as unknown as CustomEvent;
    expect(event.detail.endpoint.watchEndpoint).toEqual({ videoId: "next" });
  });

  it("aborts immediately with AdvertisementActiveError instead of waiting 10s when an ad plays", async () => {
    onNavigation(() => {
      vi.mocked(isAdShowing).mockReturnValue(true);
    });
    await expect(loadTrack("next")).rejects.toBeInstanceOf(
      AdvertisementActiveError,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels identity recovery without navigating later", async () => {
    playerId = null;
    const navigation = onNavigation();
    const controller = new AbortController();
    const loading = expect(
      loadTrack("next", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await loading;
    playerId = "other";
    await vi.advanceTimersByTimeAsync(20_000);
    expect(navigation).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not navigate when the verified song already matches, even with a stale URL", async () => {
    playerId = "next";
    const navigation = onNavigation();
    await loadTrack("next");
    expect(navigation).not.toHaveBeenCalled();
  });

  it.each(["missing", "failed"])(
    "waits out one %s identity read without reopening the playing song",
    async (mode) => {
      if (mode === "missing") vi.mocked(getPagePlayerVideoId).mockResolvedValueOnce(null);
      else vi.mocked(getPagePlayerVideoId).mockRejectedValueOnce(new Error("Player initializing"));
      const navigation = onNavigation(() => undefined);
      const loading = loadTrack("current");
      await vi.advanceTimersByTimeAsync(2_000);
      await loading;
      expect(navigation).not.toHaveBeenCalled();
    },
  );

  it.each([
    { readyState: 4 },
    { readyState: 0, currentSrc: "blob:active-media" },
    { readyState: 0, src: "https://example.test/loading-audio" },
    { readyState: 0, networkState: 2 },
  ])(
    "does not reload active/loading media whose identity remains unknown: %j",
    async (media) => {
      playerId = null;
      vi.mocked(findMediaElement).mockReturnValue(
        media as unknown as HTMLMediaElement,
      );
      const navigation = onNavigation(() => undefined);
      const result = expect(loadTrack("current")).rejects.toThrow(/identify/i);
      await vi.advanceTimersByTimeAsync(20_000);
      await result;
      expect(navigation).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([null, { readyState: 0, currentSrc: "", src: "", networkState: 0 }])(
    "can load the first song with an empty player: %j",
    async (media) => {
      playerId = null;
      vi.mocked(findMediaElement).mockReturnValue(media as HTMLMediaElement | null);
      const navigation = onNavigation();
      const loading = loadTrack("next");
      await vi.advanceTimersByTimeAsync(2_000);
      await loading;
      expect(navigation).toHaveBeenCalledTimes(1);
    },
  );

  it("waits for slow native navigation without queuing a second load", async () => {
    const navigation = onNavigation(() => {
      location.href = "https://music.youtube.com/watch?v=next";
      setTimeout(() => {
        playerId = "next";
      }, 3_000);
    });
    let settled = false;
    const loading = loadTrack("next").then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await loading;
    expect(navigation).toHaveBeenCalledTimes(1);
    expect(settled).toBe(true);
  });

  it("rejects an unverified URL-only change without forcing or duplicating playback", async () => {
    const navigation = onNavigation(() => {
      location.href = "https://music.youtube.com/watch?v=next";
    });
    const result = expect(loadTrack("next")).rejects.toThrow(/navigation/i);
    await vi.advanceTimersByTimeAsync(20_000);
    await result;
    expect(navigation).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
