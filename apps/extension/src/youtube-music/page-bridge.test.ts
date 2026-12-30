import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("YouTube Music page player bridge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("window", Object.assign(new EventTarget(), {
      setTimeout, clearTimeout,
    }));
    vi.stubGlobal("location", { href: "https://music.youtube.com/watch?v=url-only" });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function bridge(moviePlayer: object | null, legacyApi?: object) {
    const media = { pause: vi.fn() };
    vi.stubGlobal("document", {
      querySelector(selector: string) {
        if (selector === "#movie_player") return moviePlayer;
        if (selector === "ytmusic-app") return { playerApi: legacyApi };
        if (selector === "video") return media;
        return null;
      },
    });
    const module = await import("./page-bridge");
    module.installPageBridgeListener();
    return { ...module, media };
  }

  it("reads verified metadata from the actual movie player without an app.playerApi", async () => {
    const player = {
      videoId: "playing-song",
      getVideoData() { return { video_id: this.videoId, title: "Playing song" }; },
    };
    const api = await bridge(player);
    expect(await api.getPagePlayerVideoId()).toBe("playing-song");
    expect(await api.getPagePlayerTrack()).toMatchObject({ videoId: "playing-song", title: "Playing song" });
  });

  it("prefers the active movie player over stale app-level metadata", async () => {
    const api = await bridge(
      { getPlayerResponse: () => ({ videoDetails: { videoId: "actual-song" } }) },
      { getVideoData: () => ({ video_id: "stale-song" }) },
    );
    expect(await api.getPagePlayerVideoId()).toBe("actual-song");
  });

  it("retains the legacy API fallback when the movie player is not available", async () => {
    const api = await bridge(null, { getVideoData: () => ({ video_id: "legacy-song" }) });
    expect(await api.getPagePlayerVideoId()).toBe("legacy-song");
  });

  it("does not use the watch URL as verified player evidence", async () => {
    const api = await bridge({ getVideoData: () => ({}) });
    expect(await api.getPagePlayerVideoId()).toBeNull();
    // Metadata may display the URL as a placeholder, but loading cannot
    // accept that placeholder as evidence that the player changed songs.
    expect(await api.getPagePlayerTrack()).toMatchObject({ videoId: "url-only" });
  });

  it("pauses through the active player as well as the media element", async () => {
    const pauseVideo = vi.fn();
    const api = await bridge({ getVideoData: () => ({ video_id: "playing-song" }), pauseVideo });
    await api.pausePagePlayer();
    expect(pauseVideo).toHaveBeenCalledTimes(1);
    expect(api.media.pause).toHaveBeenCalledTimes(1);
  });

  it("reads the playing video ID when probing ytmusic-player-bar", async () => {
    const probed = new Map<string, object>();
    const playerBar = {
      setAttribute(_name: string, value: string) {
        probed.set(value, playerBar);
      },
      removeAttribute(name: string) {
        if (name === "data-ytm-party-probe") probed.clear();
      },
      matches(selector: string) {
        return selector === "ytmusic-player-bar";
      },
      closest() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    vi.stubGlobal("document", {
      querySelector(selector: string) {
        if (selector === "#movie_player") {
          return { getVideoData: () => ({ video_id: "bar-playing-song" }) };
        }
        const match = selector.match(/^\[data-ytm-party-probe="(.+)"\]$/);
        if (match?.[1]) return probed.get(match[1]) ?? null;
        return null;
      },
    });
    const api = await import("./page-bridge");
    api.installPageBridgeListener();

    expect(
      await api.readMainWorldElementVideoId(playerBar as unknown as Element),
    ).toBe("bar-playing-song");
  });

  it("reads Polymer __data from a probed song row without watch links", async () => {
    const probed = new Map<string, object>();
    const queueRow = {
      __data: {
        playlistPanelVideoRenderer: {
          videoId: "polymer-queue-song",
        },
      },
      setAttribute(_name: string, value: string) {
        probed.set(value, queueRow);
      },
      removeAttribute(name: string) {
        if (name === "data-ytm-party-probe") probed.clear();
      },
      matches() {
        return false;
      },
      closest() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    vi.stubGlobal("document", {
      querySelector(selector: string) {
        const match = selector.match(/^\[data-ytm-party-probe="(.+)"\]$/);
        if (match?.[1]) return probed.get(match[1]) ?? null;
        return null;
      },
    });
    const api = await import("./page-bridge");
    api.installPageBridgeListener();

    expect(
      await api.readMainWorldElementVideoId(queueRow as unknown as Element),
    ).toBe("polymer-queue-song");
  });
});
