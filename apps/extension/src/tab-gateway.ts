import type {
  ExtensionRequest,
  ExtensionResponse,
  LocalPlaybackState,
  PartyPlaybackState,
  Track,
} from "@ytm-party/shared";
import { browser } from "./browser";
import type { PlaybackApplicationResult } from "./playback-application";
import { abortable } from "./youtube-music/cancellation";

const YOUTUBE_MUSIC_URL_PREFIX = "https://music.youtube.com/";

export class YouTubeMusicTabGateway {
  async getPlayback(tabId?: number): Promise<LocalPlaybackState> {
    const targetTabId = await this.resolveTargetTabId(tabId);
    const playback = await this.sendToTab<LocalPlaybackState>(targetTabId, {
      type: "content.getPlayback",
    });
    if (playback) return playback;

    return {
      track: null,
      paused: true,
      positionSeconds: 0,
      buffering: false,
    };
  }

  async applyPlayback(
    playback: PartyPlaybackState,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<PlaybackApplicationResult> {
    signal?.throwIfAborted();
    const targetTabId = await abortable(this.resolveTargetTabId(tabId), signal);
    const result = await this.sendPlaybackCommand<PlaybackApplicationResult>(targetTabId, {
      type: "content.applyPlayback",
      playback,
    }, signal);
    if (!result) throw new Error("YouTube Music did not accept the playback command.");
    return result;
  }

  async adjustPlaybackRate(
    playbackRate: number,
    durationMs: number,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const targetTabId = await abortable(this.resolveTargetTabId(tabId), signal);
    await this.sendPlaybackCommand<null>(targetTabId, {
      type: "content.adjustPlaybackRate",
      playbackRate,
      durationMs,
    }, signal);
  }

  async getContextSong(tabId?: number): Promise<Track | null> {
    return this.sendToTab<Track>(tabId, {
      type: "content.getContextSong",
    });
  }

  async getDiagnostics(): Promise<Record<string, unknown> | null> {
    const targetTabId = await this.resolveTargetTabId();
    return this.sendToTab<Record<string, unknown>>(targetTabId, {
      type: "content.getDiagnostics",
    });
  }

  async resolvePartyTabId(preferredTabId?: number): Promise<number | null> {
    if (preferredTabId != null) {
      return await this.isMusicTab(preferredTabId) ? preferredTabId : null;
    }
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id && tab.url?.startsWith(YOUTUBE_MUSIC_URL_PREFIX)) return tab.id;
    const [musicTab] = await browser.tabs.query({ url: `${YOUTUBE_MUSIC_URL_PREFIX}*` });
    return musicTab?.id ?? null;
  }

  private async resolveTargetTabId(preferredTabId?: number): Promise<number | undefined> {
    const tabId = await this.resolvePartyTabId(preferredTabId);
    // A bound tab disappearing must not redirect room commands to a different
    // tab while the controller still accepts events from the original one.
    if (tabId === null) throw new Error("Open YouTube Music, then Rejoin playback.");
    return tabId;
  }

  private async isMusicTab(tabId: number): Promise<boolean> {
    try {
      const tab = await browser.tabs.get(tabId);
      return Boolean(tab.url?.startsWith(YOUTUBE_MUSIC_URL_PREFIX));
    } catch {
      return false;
    }
  }

  private async sendToTab<T>(
    tabId: number | undefined,
    request: ExtensionRequest,
  ): Promise<T | null> {
    if (!tabId) return null;

    let response: ExtensionResponse<T>;
    try {
      response = (await browser.tabs.sendMessage(tabId, request)) as ExtensionResponse<T>;
    } catch {
      return null;
    }

    if (!response.ok) throw new Error(response.error);
    return response.data;
  }

  private async sendPlaybackCommand<T>(
    tabId: number | undefined,
    request: Extract<ExtensionRequest, { type: "content.applyPlayback" | "content.adjustPlaybackRate" }>,
    signal?: AbortSignal,
  ): Promise<T | null> {
    signal?.throwIfAborted();
    const commandId = crypto.randomUUID();
    let acknowledgement: Promise<unknown> | undefined;
    let onAbort = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // Never resolve a replacement tab for cancellation. Bound the IPC wait
        // so a vanished content script cannot strand the Leave action.
        acknowledgement = abortable(this.sendToTab(tabId, {
          type: "content.cancelPlayback", commandId,
        }), AbortSignal.timeout(2_000)).catch(() => undefined);
        void acknowledgement.then(() => reject(signal!.reason));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const result = await Promise.race([
        this.sendToTab<T>(tabId, { ...request, commandId }), cancelled,
      ]);
      signal?.throwIfAborted();
      return result;
    } finally {
      await acknowledgement;
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
