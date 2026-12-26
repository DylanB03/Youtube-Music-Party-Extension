import { findMediaElement, isAdShowing } from "./selectors";
import { getPagePlayerVideoId } from "./page-bridge";
import { delay } from "./cancellation";

const TRACK_NAVIGATION_TIMEOUT_MS = 10_000;
const PLAYER_IDENTITY_GRACE_MS = 1_500;

export class AdvertisementActiveError extends Error {
  constructor() {
    super("YouTube Music is currently playing an advertisement.");
    this.name = "AdvertisementActiveError";
  }
}

export async function loadTrack(
  videoId: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let currentVideoId = await readVerifiedPlayerVideoId(signal);
  if (currentVideoId === null) {
    // Unknown is not evidence of a different song. Let a briefly unavailable
    // player recover before a sync correction can reopen already-playing media.
    const deadline = Date.now() + PLAYER_IDENTITY_GRACE_MS;
    while (currentVideoId === null && Date.now() < deadline) {
      await delay(200, signal);
      currentVideoId = await readVerifiedPlayerVideoId(signal);
    }
    const media = findMediaElement();
    const hasMediaSource =
      media &&
      (media.readyState > 0 ||
        media.currentSrc ||
        media.src ||
        media.networkState === HTMLMediaElement.NETWORK_LOADING);
    if (currentVideoId === null && hasMediaSource) {
      throw new Error(
        "Could not identify the playing YouTube Music song. Try again when the player is ready.",
      );
    }
  }
  signal?.throwIfAborted();
  if (currentVideoId === videoId) return;

  const targetUrl = new URL("/watch", location.origin);
  targetUrl.searchParams.set("v", videoId);
  // Dispatch one clean native navigation on ytmusic-app (falling back to
  // document) so Polymer's app router receives it and it still bubbles upward.
  dispatchYouTubeMusicNavigation(videoId, targetUrl);
  if (
    await waitForVerifiedPlayerVideoId(
      videoId,
      TRACK_NAVIGATION_TIMEOUT_MS,
      signal,
    )
  ) {
    return;
  }

  throw new Error("YouTube Music did not accept the in-page track navigation.");
}

export async function waitForMedia(
  signal?: AbortSignal,
): Promise<HTMLMediaElement> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    signal?.throwIfAborted();
    const media = findMediaElement();
    if (media && media.isConnected !== false) return media;
    await delay(200, signal);
  }
  throw new Error("Timed out waiting for YouTube Music player.");
}

async function waitForVerifiedPlayerVideoId(
  videoId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (isAdShowing()) {
      throw new AdvertisementActiveError();
    }
    if ((await readVerifiedPlayerVideoId(signal)) === videoId) return true;
    await delay(200, signal);
  }
  return false;
}

async function readVerifiedPlayerVideoId(
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    return await getPagePlayerVideoId(signal);
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function dispatchYouTubeMusicNavigation(videoId: string, url: URL): void {
  const endpoint = {
    commandMetadata: {
      webCommandMetadata: {
        url: `${url.pathname}${url.search}`,
        webPageType: "WEB_PAGE_TYPE_WATCH",
      },
    },
    watchEndpoint: { videoId },
  };
  const target =
    (typeof document.querySelector === "function"
      ? document.querySelector("ytmusic-app")
      : null) ?? document;
  target.dispatchEvent(
    new CustomEvent("yt-navigate", {
      bubbles: true,
      composed: true,
      detail: { endpoint },
    }),
  );
}
