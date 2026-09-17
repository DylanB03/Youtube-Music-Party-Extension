import type { Track } from "@ytm-party/shared";
import {
  resolvePagePlayerTrack,
  type PagePlayerResponse,
  type PagePlayerVideoData,
} from "./player-metadata";

export const PAGE_BRIDGE_REQUEST_EVENT = "ytm-party-page-command";
export const PAGE_BRIDGE_RESPONSE_EVENT = "ytm-party-page-response";
const REQUEST_TIMEOUT_MS = 5_000;

type PageBridgeCommand =
  | {
      type: "getVideoId";
    }
  | {
      type: "getTrack";
    }
  | {
      type: "loadVideoById";
      videoId: string;
    }
  | {
      type: "pause";
    };

type PageBridgeResponse<T> = {
  id: string;
  ok: boolean;
  data?: T;
  error?: string;
};

let bridgeInstalled = false;

export async function getPagePlayerVideoId(signal?: AbortSignal): Promise<string | null> {
  return sendPageCommand<string | null>({ type: "getVideoId" }, signal);
}

export async function getPagePlayerTrack(): Promise<Track | null> {
  return sendPageCommand<Track | null>({ type: "getTrack" });
}

export async function loadPagePlayerVideo(videoId: string): Promise<void> {
  await sendPageCommand<null>({ type: "loadVideoById", videoId });
}

export async function pausePagePlayer(signal?: AbortSignal): Promise<void> {
  await sendPageCommand<null>({ type: "pause" }, signal);
}

async function sendPageCommand<T>(command: PageBridgeCommand, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();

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
    loadVideoById?: (videoId: string) => void;
    pauseVideo?: () => void;
  };

  const getPlayerApi = (): PlayerApi | undefined => {
    // Current YouTube Music exposes its API on the actual HTML5 player, not
    // necessarily on ytmusic-app. Prefer it over a stale app-level reference.
    const player = document.querySelector<HTMLElement & PlayerApi>("#movie_player");
    if (player?.getVideoData || player?.getPlayerResponse) return player;
    return document.querySelector<HTMLElement & { playerApi?: PlayerApi }>("ytmusic-app")?.playerApi;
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
  // Navigation needs player evidence: the watch URL can change before the
  // player has accepted the requested song.
  const getVideoId = (): string | null => getTrack(false)?.videoId ?? null;

  window.addEventListener(PAGE_BRIDGE_REQUEST_EVENT, (event: Event) => {
    const detail = (
      event as CustomEvent<{
        id?: string;
        command?: { type?: string; videoId?: string };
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
      if (command.type === "getVideoId") {
        respond(true, getVideoId());
        return;
      }

      if (command.type === "getTrack") {
        respond(true, getTrack());
        return;
      }

      if (command.type === "loadVideoById" && command.videoId) {
        const player = getPlayerApi();
        if (!player?.loadVideoById) {
          throw new Error("YouTube Music player API is not ready.");
        }
        player.loadVideoById(command.videoId);
        respond(true, null);
        return;
      }

      if (command.type === "pause") {
        getPlayerApi()?.pauseVideo?.();
        document.querySelector("video")?.pause();
        respond(true, null);
        return;
      }

      throw new Error("Unknown YouTube Music page bridge command.");
    } catch (error) {
      respond(false, null, error instanceof Error ? error.message : String(error));
    }
  });
}
