import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PartyPlaybackState } from "@ytm-party/shared";
import {
  AutoplayBlockedError,
  ensureMediaPlaying,
  shouldPauseForPlaybackApplication,
} from "./media-control";

function playback(
  paused: boolean,
  effectiveAtMs: number,
): PartyPlaybackState {
  return {
    track: { videoId: "party-track" },
    paused,
    positionSeconds: 12,
    effectiveAtMs,
  };
}

describe("YouTube Music media control", () => {
  beforeEach(() => {
    vi.stubGlobal("HTMLMediaElement", { HAVE_FUTURE_DATA: 3 });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  it("does not pause a playing canonical track while applying it", () => {
    expect(
      shouldPauseForPlaybackApplication(playback(false, 9_000), 10_000),
    ).toBe(false);
  });

  it("pauses canonical playback that is paused or scheduled in the future", () => {
    expect(
      shouldPauseForPlaybackApplication(playback(true, 9_000), 10_000),
    ).toBe(true);
    expect(
      shouldPauseForPlaybackApplication(playback(false, 11_000), 10_000),
    ).toBe(true);
  });

  it("does not invoke play again when YouTube Music already started the song", async () => {
    const play = vi.fn(() => new Promise<void>(() => undefined));
    const media = { paused: false, readyState: 3, play } as unknown as HTMLMediaElement;

    await expect(ensureMediaPlaying(media)).resolves.toBeUndefined();
    expect(play).not.toHaveBeenCalled();
  });

  it("waits for playable data even after play fires and paused becomes false", async () => {
    vi.useFakeTimers();
    try {
      const media = Object.assign(new EventTarget(), {
        paused: true, readyState: 2, seeking: false,
        play: vi.fn(() => {
          media.paused = false;
          media.dispatchEvent(new Event("play"));
          return new Promise<void>(() => undefined);
        }),
        pause: vi.fn(),
      });
      let settled = false;
      const starting = ensureMediaPlaying(media as unknown as HTMLMediaElement).then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);
      media.readyState = 3;
      media.dispatchEvent(new Event("playing"));
      await starting;
      expect(settled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects instead of hanging when the browser play promise never settles", async () => {
    vi.useFakeTimers();
    try {
      const media = {
        paused: true,
        play: () => new Promise<void>(() => undefined),
        pause: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLMediaElement;

      const result = ensureMediaPlaying(media, 250);
      const expectation = expect(result).rejects.toThrow(
        "Timed out starting YouTube Music playback.",
      );
      await vi.advanceTimersByTimeAsync(250);

      await expectation;
      expect(media.pause).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending native play and clears its waits immediately", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      let complete!: () => void;
      const media = Object.assign(new EventTarget(), {
        paused: true, readyState: 3, seeking: false,
        play: vi.fn(() => new Promise<void>((resolve) => { complete = resolve; })),
        pause: vi.fn(),
      });
      const playing = ensureMediaPlaying(media as unknown as HTMLMediaElement, 8_000, controller.signal);
      const rejected = expect(playing).rejects.toMatchObject({ name: "AbortError" });
      controller.abort();
      await rejected;
      expect(media.pause).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      complete();
      await Promise.resolve();
      expect(media.play).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("does not pause already-playing media when cancellation arrives", async () => {
    const controller = new AbortController();
    const media = { paused: false, readyState: 3, play: vi.fn(), pause: vi.fn() } as unknown as HTMLMediaElement;
    await ensureMediaPlaying(media, 8_000, controller.signal);
    controller.abort();
    expect(media.play).not.toHaveBeenCalled();
    expect(media.pause).not.toHaveBeenCalled();
  });

  it("surfaces AutoplayBlockedError when Chrome rejects play() with NotAllowedError", async () => {
    const media = Object.assign(new EventTarget(), {
      paused: true,
      readyState: 3,
      seeking: false,
      play: vi.fn(() => Promise.reject(new DOMException("Blocked", "NotAllowedError"))),
      pause: vi.fn(),
    });
    await expect(
      ensureMediaPlaying(media as unknown as HTMLMediaElement),
    ).rejects.toBeInstanceOf(AutoplayBlockedError);
  });
});
