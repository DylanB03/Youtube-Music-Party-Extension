import { describe, expect, it, vi } from "vitest";
import {
  installTrackSelectionCapture,
  TrackSelectionStore,
} from "./track-selection";

describe("track selection store", () => {
  it("consumes a selected track only once", () => {
    const store = new TrackSelectionStore(() => 100, 1_000);
    store.remember({ videoId: "selected" });

    expect(store.take()?.videoId).toBe("selected");
    expect(store.take()).toBeNull();
  });

  it("expires stale selections", () => {
    let nowMs = 100;
    const store = new TrackSelectionStore(() => nowMs, 1_000);
    store.remember({ videoId: "selected" });

    expect(store.peek()?.videoId).toBe("selected");
    nowMs = 1_101;
    expect(store.peek()).toBeNull();
  });

  it("notifies subscribers when a track is remembered and supports unsubscribe", () => {
    const store = new TrackSelectionStore(() => 100, 1_000);
    const seen: string[] = [];
    const unsubscribe = store.subscribe((track) => {
      if (track) seen.push(track.videoId);
    });

    store.remember({ videoId: "first" });
    unsubscribe();
    store.remember({ videoId: "second" });

    expect(seen).toEqual(["first"]);
  });

  it("ignores stale async MAIN-world probes after a newer contextmenu capture", async () => {
    class FakeElement {}
    vi.stubGlobal("Element", FakeElement);
    const store = new TrackSelectionStore(() => 100, 10_000);
    const target = new EventTarget();
    const fakeElement = Object.assign(new FakeElement(), {
      closest: (selector: string) =>
        selector.includes("ytmusic-responsive-list-item-renderer")
          ? fakeElement
          : null,
      querySelector: () => null,
      querySelectorAll: () => [],
      getAttribute: () => null,
      matches: () => false,
    });

    let resolveFirst!: (value: string | null) => void;
    let resolveSecond!: (value: string | null) => void;
    const readProbe = vi
      .fn<() => Promise<string | null>>()
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveFirst = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveSecond = resolve; }),
      );

    const stop = installTrackSelectionCapture(
      store,
      target as unknown as Document,
      readProbe,
    );
    try {
      const eventA = Object.assign(new Event("contextmenu"), {
        composedPath: () => [fakeElement],
      });
      const eventB = Object.assign(new Event("contextmenu"), {
        composedPath: () => [fakeElement],
      });
      target.dispatchEvent(eventA);
      target.dispatchEvent(eventB);

      resolveSecond("newer-track");
      await Promise.resolve();
      await Promise.resolve();
      expect(store.peek()?.videoId).toBe("newer-track");

      store.clear();
      resolveFirst("stale-track");
      await Promise.resolve();
      await Promise.resolve();
      expect(store.peek()).toBeNull();
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });
});
