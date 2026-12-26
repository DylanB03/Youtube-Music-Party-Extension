import type { PartyPlaybackState } from "@ytm-party/shared";

export const MEDIA_PLAY_TIMEOUT_MS = 8_000;

export class AutoplayBlockedError extends Error {
  constructor() {
    super(
      "Chrome blocked automatic playback. Interact with YouTube Music, then click Rejoin playback.",
    );
    this.name = "AutoplayBlockedError";
  }
}

/**
 * Preserve playback that YouTube Music has already started. Only pause when
 * the room is paused or is waiting for a scheduled future start.
 */
export function shouldPauseForPlaybackApplication(
  playback: PartyPlaybackState,
  nowMs = Date.now(),
): boolean {
  return playback.paused || playback.effectiveAtMs > nowMs;
}

/**
 * Resolve once playback has actually started and bound the browser play
 * promise so an unsettled HTMLMediaElement.play() cannot strand an extension
 * request indefinitely.
 */
export async function ensureMediaPlaying(
  media: HTMLMediaElement,
  timeoutMs = MEDIA_PLAY_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const isPlaying = () =>
    !media.paused &&
    !media.seeking &&
    !media.ended &&
    !media.error &&
    media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  if (isPlaying()) return;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let requestedPlay = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timeout);
      globalThis.clearInterval(poll);
      media.removeEventListener("playing", checkPlaying);
      media.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        if (requestedPlay && !isPlaying()) media.pause();
        if (
          error instanceof Error &&
          error.name === "NotAllowedError"
        ) {
          reject(new AutoplayBlockedError());
        } else {
          reject(error);
        }
      } else {
        resolve();
      }
    };
    const checkPlaying = () => {
      if (isPlaying()) finish();
    };
    const onError = () => finish(new Error("YouTube Music could not play this song."));
    const onAbort = () => finish(signal!.reason);
    const poll = globalThis.setInterval(checkPlaying, 50);
    const timeout = globalThis.setTimeout(() => {
      if (isPlaying()) {
        finish();
        return;
      }
      finish(new Error("Timed out starting YouTube Music playback."));
    }, timeoutMs);

    media.addEventListener("playing", checkPlaying);
    media.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      requestedPlay = true;
      void media.play().then(checkPlaying, (error) => finish(error));
    } catch (error) {
      finish(error);
    }
  });
}
