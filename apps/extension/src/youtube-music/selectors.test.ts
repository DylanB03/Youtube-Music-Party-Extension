import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findVideoIdInRendererData,
  isSongMenuTrigger,
  videoIdFromThumbnailUrl,
} from "./selectors";

describe("YouTube Music selector fallbacks", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads queue video IDs from nested renderer data", () => {
    expect(
      findVideoIdInRendererData({
        playlistPanelVideoRenderer: {
          menu: {},
          videoId: "queue-video",
        },
      }),
    ).toBe("queue-video");
  });

  it("reads song video IDs from play navigation endpoints", () => {
    expect(
      findVideoIdInRendererData({
        overlay: {
          content: {
            playNavigationEndpoint: {
              watchEndpoint: {
                videoId: "featured-video",
              },
            },
          },
        },
      }),
    ).toBe("featured-video");
  });

  it("safely handles cyclic renderer data", () => {
    const data: Record<string, unknown> = {};
    data.self = data;

    expect(findVideoIdInRendererData(data)).toBeNull();
  });

  it("extracts video IDs from native queue thumbnail URLs", () => {
    expect(
      videoIdFromThumbnailUrl(
        "https://i.ytimg.com/vi_webp/queue-video/mqdefault.webp",
      ),
    ).toBe("queue-video");
  });

  it("recognizes localized menu buttons inside ytmusic-menu-renderer while rejecting like buttons", () => {
    class FakeElement {}
    vi.stubGlobal("Element", FakeElement);
    const localizedMenuButton = Object.assign(new FakeElement(), {
      getAttribute: (name: string) => (name === "aria-label" ? "Menú" : null),
      matches: () => false,
      closest: (selector: string) => {
        if (selector.includes("ytmusic-like-button-renderer")) return null;
        if (selector === "ytmusic-menu-renderer") return {};
        if (selector.includes("button")) return localizedMenuButton;
        return null;
      },
    });
    const likeButtonInsideMenu = Object.assign(new FakeElement(), {
      getAttribute: (name: string) => (name === "aria-label" ? "Like" : null),
      matches: () => false,
      closest: (selector: string) => {
        if (selector.includes("ytmusic-like-button-renderer")) return {};
        if (selector === "ytmusic-menu-renderer") return {};
        if (selector.includes("button")) return likeButtonInsideMenu;
        return null;
      },
    });

    expect(isSongMenuTrigger(localizedMenuButton as unknown as EventTarget)).toBe(true);
    expect(isSongMenuTrigger(likeButtonInsideMenu as unknown as EventTarget)).toBe(false);
  });
});
