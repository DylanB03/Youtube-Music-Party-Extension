import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import path from "node:path";
import type { ExtensionRequest, ExtensionResponse } from "@ytm-party/shared";
import type { SessionView } from "../../apps/extension/src/session-types";

async function controlledMusic(context: BrowserContext, initialId = "current"): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`https://music.youtube.com/watch?v=${initialId}`);
  await page.evaluate(async (initial) => {
    let videoId = initial;
    const media = document.querySelector("video")!;
    const samples = 120 * 8_000;
    const wav = new Uint8Array(44 + samples); wav.fill(128, 44);
    const header = new DataView(wav.buffer);
    const text = (offset: number, value: string) => wav.set(new TextEncoder().encode(value), offset);
    text(0, "RIFF"); header.setUint32(4, 36 + samples, true);
    text(8, "WAVE"); text(12, "fmt "); header.setUint32(16, 16, true);
    header.setUint16(20, 1, true); header.setUint16(22, 1, true);
    header.setUint32(24, 8_000, true); header.setUint32(28, 8_000, true);
    header.setUint16(32, 1, true); header.setUint16(34, 8, true);
    text(36, "data"); header.setUint32(40, samples, true);
    media.muted = true;
    media.src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
    await new Promise<void>((resolve) => media.addEventListener("canplay", () => resolve(), { once: true }));
    media.currentTime = 4;
    await media.play();
    Object.assign(document.querySelector("#movie_player")!, {
      getVideoData: () => ({ video_id: videoId, title: "Controlled track" }),
      getPlayerResponse: () => ({ videoDetails: { videoId } }),
      pauseVideo: () => media.pause(),
    });
    document.addEventListener("yt-navigate", (event) => {
      videoId = (event as CustomEvent).detail.endpoint.watchEndpoint.videoId;
      history.replaceState({}, "", `/watch?v=${videoId}`);
      media.currentTime = 0;
      void media.play();
    });
  }, initialId);
  return page;
}

async function setup() {
  const extension = path.resolve("apps/extension/.output/chrome-mv3");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await context.route("https://music.youtube.com/**", (route) => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html><body><ytmusic-app><div id="movie_player"><video></video></div></ytmusic-app></body></html>',
  }));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const music = await controlledMusic(context);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
  const command = async (message: ExtensionRequest): Promise<SessionView> => {
    const response = await panel.evaluate((request) => chrome.runtime.sendMessage(request), message) as ExtensionResponse<SessionView>;
    if (!response.ok) throw new Error(response.error);
    return response.data;
  };
  const [tab] = await panel.evaluate(() => chrome.tabs.query({ url: "https://music.youtube.com/*" }));
  await panel.evaluate((id) => chrome.tabs.update(id, { active: true }), tab!.id!);
  await expect.poll(async () => {
    try { return await panel.evaluate((id) => chrome.tabs.sendMessage(id, { type: "content.getPlayback" }), tab!.id!); }
    catch { return null; }
  }).toMatchObject({ ok: true, data: { track: { videoId: "current" } } });
  return { context, music, panel, command };
}

test("Leave cancels the server-scheduled start without pausing ordinary playback", async () => {
  const { context, music, command } = await setup();
  try {
    await command({ type: "party.create", displayName: "Lifecycle test host" });
    await expect.poll(async () => (await command({ type: "party.getState" })).state?.revision).toBeGreaterThan(0);
    await command({ type: "party.leave" });
    expect(await music.evaluate(() => document.querySelector("video")!.paused)).toBe(false);

    await command({ type: "party.create", displayName: "Cancellation test host" });
    await expect.poll(async () => (await command({ type: "party.getState" })).state?.revision).toBeGreaterThan(0);
    await command({ type: "party.queueAdd", track: { videoId: "next" } });
    await command({ type: "party.skip" });
    // The actual local backend prepares the track and releases it one second
    // in the future. Wait until the real content command is holding that start.
    await expect.poll(async () => {
      const state = (await command({ type: "party.getState" })).state;
      const paused = await music.evaluate(() => document.querySelector("video")!.paused);
      return state?.playback.track?.videoId === "next" && !state.playback.paused &&
        state.playback.effectiveAtMs > Date.now() && paused;
    }, { intervals: [20], timeout: 10_000 }).toBe(true);
    expect((await command({ type: "party.leave" })).roomId).toBeNull();
    await music.waitForTimeout(1_500);
    expect(await music.evaluate(() => document.querySelector("video")!.paused)).toBe(true);
  } finally {
    try { await command({ type: "party.leave" }); }
    finally { await context.close(); }
  }
});

test("Rejoin binds host controls to the replacement Music tab", async () => {
  const { context, music, command } = await setup();
  try {
    await command({ type: "party.create", displayName: "Tab replacement test host" });
    await expect.poll(async () => (await command({ type: "party.getState" })).state?.revision).toBeGreaterThan(0);
    const replacement = await controlledMusic(context, "unrelated");
    await music.close();
    expect((await command({ type: "party.rejoinPlayback" })).localSyncStatus).toBe("in_sync");
    await replacement.waitForTimeout(1_000); // adapter's intentional echo-suppression window
    await replacement.evaluate(() => document.querySelector("video")!.pause());
    await expect.poll(async () => (await command({ type: "party.getState" })).state?.playback.paused).toBe(true);
  } finally {
    try { await command({ type: "party.leave" }); }
    finally { await context.close(); }
  }
});
