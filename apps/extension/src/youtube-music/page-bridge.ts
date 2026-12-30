import type { Track } from "@ytm-party/shared";
import {
  resolvePagePlayerTrack,
  type PagePlayerResponse,
  type PagePlayerVideoData,
} from "./player-metadata";
import { findVideoIdInRendererData } from "./selectors";

export const PAGE_BRIDGE_REQUEST_EVENT = "ytm-party-page-command";
export const PAGE_BRIDGE_RESPONSE_EVENT = "ytm-party-page-response";
const PAGE_BRIDGE_CONNECT_MESSAGE = "ytm-party-bridge-connect";
const REQUEST_TIMEOUT_MS = 5_000;

type PageBridgeCommand =
  | { type: "getVideoId" }
  | { type: "getTrack" }
  | { type: "getPlayerStatus" }
  | { type: "readElementVideoId"; markerId: string }
  | { type: "pause" };

export type PagePlayerStatus = {
  videoId: string | null;
  track: Track | null;
  playerState: number | null;
  adShowing: boolean;
};

type PageBridgeResponse<T> = {
  id: string;
  ok: boolean;
  data?: T;
  error?: string;
};

let bridgeInstalled = false;
let clientPort: MessagePort | null = null;
const pendingPortRequests = new Map<
  string,
  {
    resolve: (data: unknown) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
  }
>();

export async function getPagePlayerVideoId(
  signal?: AbortSignal,
): Promise<string | null> {
  return sendPageCommand<string | null>({ type: "getVideoId" }, signal);
}

export async function getPagePlayerTrack(): Promise<Track | null> {
  return sendPageCommand<Track | null>({ type: "getTrack" });
}

export async function getPagePlayerStatus(
  signal?: AbortSignal,
): Promise<PagePlayerStatus> {
  return sendPageCommand<PagePlayerStatus>({ type: "getPlayerStatus" }, signal);
}

export async function readMainWorldElementVideoId(
  element: Element,
): Promise<string | null> {
  const markerId = crypto.randomUUID();
  element.setAttribute("data-ytm-party-probe", markerId);
  try {
    return await sendPageCommand<string | null>({
      type: "readElementVideoId",
      markerId,
    });
  } catch {
    return null;
  } finally {
    element.removeAttribute("data-ytm-party-probe");
  }
}

export async function pausePagePlayer(signal?: AbortSignal): Promise<void> {
  await sendPageCommand<null>({ type: "pause" }, signal);
}

function ensureClientPort(): MessagePort | null {
  if (clientPort) return clientPort;
  if (
    typeof MessageChannel === "undefined" ||
    typeof window.postMessage !== "function" ||
    typeof location === "undefined" ||
    !location.origin ||
    location.origin === "null"
  ) {
    return null;
  }
  try {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent<PageBridgeResponse<unknown>>) => {
      const response = event.data;
      if (!response?.id) return;
      const pending = pendingPortRequests.get(response.id);
      if (!pending) return;
      pending.cleanup();
      if (response.ok) {
        pending.resolve(response.data);
      } else {
        pending.reject(
          new Error(response.error ?? "YouTube Music page bridge failed."),
        );
      }
    };
    channel.port1.start();
    window.postMessage(
      { type: PAGE_BRIDGE_CONNECT_MESSAGE },
      location.origin,
      [channel.port2],
    );
    clientPort = channel.port1;
    return clientPort;
  } catch {
    return null;
  }
}

async function sendPageCommand<T>(
  command: PageBridgeCommand,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();

  // Prefer the private MessageChannel port in real browser contexts; fall back
  // to CustomEvent when running in lightweight EventTarget test harnesses.
  const port = ensureClientPort();
  if (port) {
    return new Promise<T>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        cleanup();
        // Reset port in case the MAIN-world bridge had not booted yet.
        if (clientPort === port) {
          port.close();
          clientPort = null;
        }
        reject(new Error("Timed out waiting for YouTube Music page bridge."));
      }, REQUEST_TIMEOUT_MS);

      const cleanup = () => {
        window.clearTimeout(timeout);
        pendingPortRequests.delete(id);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signal!.reason);
      };

      pendingPortRequests.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        cleanup,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      port.postMessage({ id, command });
    });
  }

  return new Promise<T>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for YouTube Music page bridge."));
    }, REQUEST_TIMEOUT_MS);

    const onResponse = (event: Event) => {
      const response = (event as CustomEvent<PageBridgeResponse<T>>).detail;
      if (!response || response.id !== id) return;
      cleanup();
      if (response.ok) {
        resolve(response.data as T);
      } else {
        reject(new Error(response.error ?? "YouTube Music page bridge failed."));
      }
    };

    const cleanup = () => {
      window.clearTimeout(timeout);
      window.removeEventListener(PAGE_BRIDGE_RESPONSE_EVENT, onResponse);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal!.reason);
    };

    window.addEventListener(PAGE_BRIDGE_RESPONSE_EVENT, onResponse);
    signal?.addEventListener("abort", onAbort, { once: true });
    window.dispatchEvent(
      new CustomEvent(PAGE_BRIDGE_REQUEST_EVENT, {
        detail: { id, command },
      }),
    );
  });
}

export function installPageBridgeListener(): void {
  if (bridgeInstalled) return;
  bridgeInstalled = true;

  type PlayerApi = {
    getVideoData?: () => PagePlayerVideoData;
    getPlayerResponse?: () => PagePlayerResponse;
    getPlayerState?: () => number;
    getAdState?: () => number;
    pauseVideo?: () => void;
  };

  const getPlayerApi = (): PlayerApi | undefined => {
    const player = document.querySelector<HTMLElement & PlayerApi>("#movie_player");
    if (player?.getVideoData || player?.getPlayerResponse) return player;
    return document.querySelector<HTMLElement & { playerApi?: PlayerApi }>(
      "ytmusic-app",
    )?.playerApi;
  };

  const getTrack = (allowUrlFallback = true): Track | null => {
    const player = getPlayerApi();
    const videoData = player?.getVideoData?.();
    const playerResponse = player?.getPlayerResponse?.();
    return resolvePagePlayerTrack(
      videoData,
      playerResponse,
      allowUrlFallback ? new URL(location.href).searchParams.get("v") : null,
    );
  };

  const getVideoId = (): string | null => getTrack(false)?.videoId ?? null;

  const isAdShowing = (): boolean => {
    const player = getPlayerApi();
    if (typeof player?.getAdState === "function") {
      try {
        if (player.getAdState() === 1) return true;
      } catch {
        // Ignore player method errors during boot.
      }
    }
    return Boolean(
      document.querySelector(
        ".ad-showing, .ytp-ad-player-overlay, ytmusic-player-bar[is-advertisement]",
      ),
    );
  };

  const readElementVideoId = (markerId: string): string | null => {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(markerId)
        : markerId.replace(/["\\]/g, "\\$&");
    const target = document.querySelector<HTMLElement>(
      `[data-ytm-party-probe="${escaped}"]`,
    );
    if (!target) return null;
    if (
      target.matches?.("ytmusic-player-bar") ||
      target.closest?.("ytmusic-player-bar")
    ) {
      const playingId = getVideoId();
      if (playingId) return playingId;
    }
    const childRenderers =
      typeof target.querySelectorAll === "function"
        ? Array.from(
            target.querySelectorAll<HTMLElement>(
              "ytmusic-play-button-renderer, ytmusic-menu-renderer, ytmusic-item-thumbnail-overlay-renderer, yt-lockup-view-model",
            ),
          )
        : [];
    const dataHosts: HTMLElement[] = [target, ...childRenderers];
    const cardRenderer = target.closest?.<HTMLElement>(
      "ytmusic-card-shelf-renderer",
    );
    if (cardRenderer) dataHosts.push(cardRenderer);
    for (const host of dataHosts) {
      const record = host as HTMLElement & {
        data?: unknown;
        __data?: unknown;
        __dataHost?: { data?: unknown };
        polymerController?: { data?: unknown };
      };
      const candidates = [
        record.data,
        record.__data,
        record.polymerController?.data,
        record.__dataHost?.data,
      ];
      for (const candidate of candidates) {
        try {
          const videoId = findVideoIdInRendererData(candidate);
          if (videoId) return videoId;
        } catch {
          // Continue to next candidate.
        }
      }
    }
    return null;
  };

  const executeCommand = (command: { type?: string; markerId?: string }): unknown => {
    if (command.type === "getVideoId") return getVideoId();
    if (command.type === "getTrack") return getTrack();
    if (command.type === "getPlayerStatus") {
      const player = getPlayerApi();
      let playerState: number | null = null;
      try {
        const state = player?.getPlayerState?.();
        if (typeof state === "number" && Number.isFinite(state)) {
          playerState = state;
        }
      } catch {
        playerState = null;
      }
      return {
        videoId: getVideoId(),
        track: getTrack(),
        playerState,
        adShowing: isAdShowing(),
      } satisfies PagePlayerStatus;
    }
    if (command.type === "readElementVideoId" && command.markerId) {
      return readElementVideoId(command.markerId);
    }
    if (command.type === "pause") {
      getPlayerApi()?.pauseVideo?.();
      (
        document.querySelector<HTMLMediaElement>("#movie_player video") ??
        document.querySelector<HTMLMediaElement>("video")
      )?.pause();
      return null;
    }
    throw new Error("Unknown YouTube Music page bridge command.");
  };

  window.addEventListener("message", (event: Event) => {
    const messageEvent = event as MessageEvent<{ type?: string }>;
    if (messageEvent.source !== window) return;
    if (
      typeof location !== "undefined" &&
      location.origin &&
      messageEvent.origin !== location.origin
    ) {
      return;
    }
    if (messageEvent.data?.type !== PAGE_BRIDGE_CONNECT_MESSAGE) return;
    const port = messageEvent.ports?.[0];
    if (!port) return;
    port.onmessage = (
      portEvent: MessageEvent<{
        id?: string;
        command?: { type?: string; markerId?: string };
      }>,
    ) => {
      const id = portEvent.data?.id;
      const command = portEvent.data?.command;
      if (!id || !command?.type) return;
      try {
        port.postMessage({ id, ok: true, data: executeCommand(command) });
      } catch (error) {
        port.postMessage({
          id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    port.start();
  });

  window.addEventListener(PAGE_BRIDGE_REQUEST_EVENT, (event: Event) => {
    const detail = (
      event as CustomEvent<{
        id?: string;
        command?: { type?: string; markerId?: string };
      }>
    ).detail;
    const id = detail?.id;
    const command = detail?.command;
    if (!id || !command?.type) return;

    const respond = (ok: boolean, data?: unknown, error?: string) => {
      window.dispatchEvent(
        new CustomEvent(PAGE_BRIDGE_RESPONSE_EVENT, {
          detail: { id, ok, data, error },
        }),
      );
    };

    try {
      respond(true, executeCommand(command));
    } catch (error) {
      respond(false, null, error instanceof Error ? error.message : String(error));
    }
  });
}
