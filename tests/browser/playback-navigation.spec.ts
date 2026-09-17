import { chromium, expect, test } from "@playwright/test";
import path from "node:path";

test("slow track loads and later sync corrections do not restart playback", async () => {
  const extensionPath = path.resolve("apps/extension/.output/chrome-mv3");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });

  try {
    // This is a controlled player, not a claim about signed-in YouTube playback.
    // Exercise the real extension's isolated-world/main-world message bridge.
    await context.route("https://music.youtube.com/**", (route) => route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><body><ytmusic-app><div id="movie_player"><video></video></div></ytmusic-app><a href="/watch?v=next&list=RDAMVMnext&start_radio=1">Radio link</a></body></html>',
    }));
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent("serviceworker");
    const extensionId = new URL(worker.url()).host;
    const musicPage = await context.newPage();
    await musicPage.goto("https://music.youtube.com/watch?v=current");
    await musicPage.evaluate(async () => {
      let videoId = "current";
      const fixture = {
        navigations: 0, clicks: 0, directLoads: 0, nativeLoads: 0,
        identityUnavailableUntilMs: 0,
      };
      Object.assign(window, { navigationFixture: fixture });
      const media = document.querySelector("video")!;
      // Real silent media keeps readyState/currentTime/paused meaningful in
      // both JS worlds; main-world property overrides do not cross isolation.
      const samples = 180 * 8_000;
      const wav = new Uint8Array(44 + samples);
      wav.fill(128, 44);
      const header = new DataView(wav.buffer);
      const writeText = (offset: number, value: string) => {
        wav.set(new TextEncoder().encode(value), offset);
      };
      writeText(0, "RIFF"); header.setUint32(4, 36 + samples, true);
      writeText(8, "WAVE"); writeText(12, "fmt ");
      header.setUint32(16, 16, true); header.setUint16(20, 1, true);
      header.setUint16(22, 1, true); header.setUint32(24, 8_000, true);
      header.setUint32(28, 8_000, true); header.setUint16(32, 1, true);
      header.setUint16(34, 8, true); writeText(36, "data");
      header.setUint32(40, samples, true);
      media.muted = true;
      media.src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
      await new Promise<void>((resolve) => media.addEventListener("canplay", () => resolve(), { once: true }));
      media.currentTime = 8;
      await media.play();
      const acceptNativeLoad = (id: string) => {
        fixture.nativeLoads += 1;
        videoId = id;
        media.currentTime = 0;
        void media.play();
      };
      Object.assign(document.querySelector("#movie_player")!, {
        getVideoData: () => Date.now() < fixture.identityUnavailableUntilMs
          ? {} : { video_id: videoId, title: "Controlled song" },
        getPlayerResponse: () => Date.now() < fixture.identityUnavailableUntilMs
          ? {} : { videoDetails: { videoId } },
        loadVideoById(id: string) {
          fixture.directLoads += 1;
          acceptNativeLoad(id);
        },
        pauseVideo() { media.pause(); },
      });
      document.addEventListener("yt-navigate", (event) => {
        const id = (event as CustomEvent).detail.endpoint.watchEndpoint.videoId;
        fixture.navigations += 1;
        history.replaceState({}, "", `/watch?v=${id}`);
        // Exceeds the old 1.5s forced-load fallback. A second load would first
        // satisfy verification, then this original request would reset it again.
        setTimeout(() => acceptNativeLoad(id), 3_000);
      });
      document.addEventListener("click", (event) => {
        const link = (event.target as Element).closest("a");
        if (!link) return;
        event.preventDefault();
        fixture.clicks += 1;
        const id = new URL(link.href).searchParams.get("v")!;
        setTimeout(() => acceptNativeLoad(id), 5_000);
      });
    });
    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    const [musicTab] = await extensionPage.evaluate(() => chrome.tabs.query({
      url: "https://music.youtube.com/*",
    }));
    const tabId = musicTab!.id!;
    await expect.poll(async () => {
      try {
        return await extensionPage.evaluate((id) => chrome.tabs.sendMessage(id, {
          type: "content.getPlayback",
        }), tabId);
      } catch { return null; }
    }).toMatchObject({ ok: true, data: { track: { videoId: "current" } } });

    const apply = (effectiveAtMs: number) => extensionPage.evaluate(async ({ id, start }) => {
      return chrome.tabs.sendMessage(id, {
        type: "content.applyPlayback",
        playback: {
          track: { videoId: "next" }, paused: false,
          positionSeconds: 8, effectiveAtMs: start,
        },
      });
    }, { id: tabId, start: effectiveAtMs });
    const start = Date.now();
    expect(await apply(start)).toEqual({ ok: true, data: "applied" });
    // Wait beyond both delayed requests: an immediate successful reply does
    // not establish that no pending native load can still restart the song.
    await musicPage.waitForTimeout(3_000);
    const fixtureState = () => musicPage.evaluate(() => ({
      ...(window as unknown as { navigationFixture: object }).navigationFixture,
      position: document.querySelector("video")!.currentTime,
    }));
    expect(await fixtureState()).toMatchObject({ navigations: 1, clicks: 0, directLoads: 0, nativeLoads: 1 });
    expect((await fixtureState()).position).toBeGreaterThan(13);

    // Reapplying the current timeline, including a brief identity gap, must
    // preserve playback instead of navigating to the song again.
    await musicPage.evaluate(() => {
      (window as unknown as { navigationFixture: { identityUnavailableUntilMs: number } })
        .navigationFixture.identityUnavailableUntilMs = Date.now() + 500;
    });
    expect(await apply(start)).toEqual({ ok: true, data: "applied" });
    expect(await fixtureState()).toMatchObject({ navigations: 1, clicks: 0, directLoads: 0, nativeLoads: 1 });
    expect((await fixtureState()).position).toBeGreaterThan(13);
  } finally {
    await context.close();
  }
});
