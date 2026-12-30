import { chromium, expect, test } from "@playwright/test";
import path from "node:path";
import {
  createTestParty,
  PartyTestClient,
} from "./support/party-test-client";

test("loads the extension content script on YouTube Music", async () => {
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
    let serviceWorker = context.serviceWorkers()[0];
    if (!serviceWorker) serviceWorker = await context.waitForEvent("serviceworker");
    const extensionId = new URL(serviceWorker.url()).host;

    const musicPage = await context.newPage();
    await musicPage.goto("https://music.youtube.com/", {
      waitUntil: "domcontentloaded",
    });

    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    const diagnostics = await extensionPage.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        url: "https://music.youtube.com/*",
      });
      if (!tab?.id) throw new Error("YouTube Music tab was not found.");

      const startedAt = Date.now();
      while (Date.now() - startedAt < 10_000) {
        try {
          return await chrome.tabs.sendMessage(tab.id, {
            type: "content.getDiagnostics",
          });
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      throw new Error("The YouTube Music content script did not respond.");
    });

    expect(diagnostics.ok).toBe(true);
    expect(diagnostics.data.href).toContain("music.youtube.com");
    expect(diagnostics.data.playback).toBeDefined();

    await musicPage.evaluate(() => {
      const row = document.createElement("ytmusic-responsive-list-item-renderer");
      row.setAttribute("data-party-test-row", "");

      const link = document.createElement("a");
      link.href = "/watch?v=party-menu-test";
      link.className = "title";
      link.textContent = "Synthetic Party Track";

      const artist = document.createElement("span");
      artist.className = "subtitle";
      artist.textContent = "Synthetic Artist";

      const trigger = document.createElement("div");
      trigger.dataset.id = "menu";
      const triggerShadow = trigger.attachShadow({ mode: "open" });
      const triggerButton = document.createElement("button");
      triggerButton.type = "button";
      triggerButton.setAttribute("aria-label", "Action menu");
      triggerShadow.append(triggerButton);

      row.append(link, artist, trigger);
      document.body.append(row);
      triggerButton.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          composed: true,
        }),
      );

      const popup = document.createElement("ytmusic-menu-popup-renderer");
      document.body.append(popup);
      window.setTimeout(() => {
        const list = document.createElement("yt-list-view-model");
        const nativeAction = document.createElement(
          "ytmusic-menu-service-item-renderer",
        );
        nativeAction.textContent = "Start radio";
        list.append(nativeAction);
        popup.append(list);
      }, 100);
    });

    const injectedAction = musicPage.locator("[data-ytm-party-menu-action]");
    await expect(injectedAction).toHaveAttribute(
      "data-ytm-party-track-id",
      "party-menu-test",
    );
    await expect
      .poll(() =>
        injectedAction.evaluate(
          (action) => action.parentElement?.firstElementChild === action,
        ),
      )
      .toBe(true);
    const actionButton = injectedAction.locator("button");
    await expect(actionButton).toBeDisabled();
    await expect(actionButton).toContainText("Join or create a party");

    const secondMusicPage = await context.newPage();
    await secondMusicPage.goto("https://music.youtube.com/", {
      waitUntil: "domcontentloaded",
    });
    await extensionPage.getByRole("button", { name: "Create party" }).click();
    await expect(
      extensionPage.getByText("Invite listeners", { exact: true }),
    ).toBeVisible();
    await extensionPage
      .getByRole("button", { name: "Open room menu" })
      .click();
    await expect(
      extensionPage.getByRole("menuitem", { name: "Leave party" }),
    ).toBeVisible();
    await extensionPage.keyboard.press("Escape");
    await expect(
      extensionPage.getByRole("menuitem", { name: "Leave party" }),
    ).toHaveCount(0);

    await musicPage.evaluate(() => {
      document.querySelector("ytmusic-menu-popup-renderer")?.remove();
      document.querySelector("[data-party-test-row]")?.remove();
      const row = document.createElement("ytmusic-responsive-list-item-renderer");
      row.setAttribute("data-party-test-row", "");
      const link = document.createElement("a");
      link.href = "/watch?v=host-menu-test";
      link.className = "title";
      link.textContent = "Host Menu Track";
      const trigger = document.createElement("button");
      trigger.setAttribute("aria-label", "More actions");
      row.append(link, trigger);
      document.body.append(row);
      trigger.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          composed: true,
        }),
      );
      const popup = document.createElement("ytmusic-menu-popup-renderer");
      popup.append(document.createElement("yt-list-view-model"));
      document.body.append(popup);
    });

    const hostAction = musicPage
      .locator('[data-ytm-party-menu-action][data-ytm-party-track-id="host-menu-test"]')
      .locator("button");
    await expect(hostAction).toBeEnabled();
    await expect(hostAction).toContainText("Add this song for everyone");
    await musicPage.evaluate(() => {
      document.querySelectorAll("video").forEach((video) => video.remove());
      document.body.append(document.createElement("video"));
      document.addEventListener(
        "yt-navigate",
        (event) => {
          const navigation = event as CustomEvent<{
            endpoint?: { watchEndpoint?: { videoId?: string } };
          }>;
          const videoId = navigation.detail.endpoint?.watchEndpoint?.videoId;
          if (videoId) history.pushState({}, "", `/watch?v=${videoId}`);
        },
        { once: true },
      );
    });
    await hostAction.click();
    await expect(hostAction).toContainText("Added");
    const startedPlayback = await extensionPage.evaluate(() =>
      chrome.runtime.sendMessage({ type: "party.getState" }),
    );
    expect(startedPlayback.data.state.playback.track.videoId).toBe("host-menu-test");
    expect(startedPlayback.data.state.queue).toEqual([]);

    const selectionDiagnostics = await extensionPage.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        url: "https://music.youtube.com/*",
      });
      if (!tab?.id) throw new Error("YouTube Music tab was not found.");
      return chrome.tabs.sendMessage(tab.id, {
        type: "content.getDiagnostics",
      });
    });
    expect(selectionDiagnostics.data.lastContextTrack).toBeNull();

    await musicPage.evaluate(() => {
      document.querySelector("ytmusic-menu-popup-renderer")?.remove();
      document.querySelector("[data-party-test-row]")?.remove();

      const row = document.createElement("ytmusic-responsive-list-item-renderer");
      const link = document.createElement("a");
      link.href = "/watch?v=party-fallback-test";
      link.className = "title";
      link.textContent = "Fallback Party Track";
      const trigger = document.createElement("div");
      trigger.dataset.id = "menu";
      const shadow = trigger.attachShadow({ mode: "open" });
      const button = document.createElement("button");
      button.setAttribute("aria-label", "Action menu");
      shadow.append(button);
      row.append(link, trigger);
      document.body.append(row);
      button.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          clientX: 120,
          clientY: 120,
          composed: true,
        }),
      );
    });

    const fallbackAction = musicPage.locator(
      "[data-ytm-party-menu-fallback] [data-ytm-party-menu-action]",
    );
    await expect(fallbackAction).toHaveAttribute(
      "data-ytm-party-track-id",
      "party-fallback-test",
    );

    await musicPage.evaluate(() => {
      document.querySelectorAll("video").forEach((video) => video.remove());
      const marker = document.createElement("div");
      marker.dataset.partyNavigationMarker = "preserved";
      document.body.append(marker);
      document.body.append(document.createElement("video"));
      document.querySelector("#movie_player")?.remove();
      const app =
        document.querySelector("ytmusic-app") ??
        document.body.appendChild(document.createElement("ytmusic-app"));
      const playerApi = {
        currentVideoId: "host-menu-test",
        currentTitle: "Host Menu Track",
        currentArtist: "Host Menu Artist",
        getVideoData() {
          return {
            video_id: this.currentVideoId,
            title: this.currentTitle,
            author: this.currentArtist,
          };
        },
        getPlayerResponse() {
          return {
            videoDetails: {
              videoId: this.currentVideoId,
              title: this.currentTitle,
              author: this.currentArtist,
            },
          };
        },
        loadVideoById(videoId: string) {
          this.currentVideoId = videoId;
          this.currentTitle = "Verified Party Song";
          this.currentArtist = "Verified Party Artist";
          const media = document.querySelector("video");
          if (media) {
            Object.defineProperty(media, "readyState", {
              configurable: true,
              value: HTMLMediaElement.HAVE_FUTURE_DATA,
            });
            window.setTimeout(() => {
              media.dispatchEvent(new Event("canplay"));
            }, 50);
          }
        },
        pauseVideo() {
          return undefined;
        },
      };
      Object.defineProperty(app, "playerApi", {
        configurable: true,
        value: playerApi,
      });
      document.addEventListener("yt-navigate", (event) => {
        const videoId = (event as CustomEvent).detail.endpoint?.watchEndpoint?.videoId;
        if (!videoId) return;
        history.pushState({}, "", `/watch?v=${videoId}`);
        // Native navigation, not the adapter, owns the player load.
        window.setTimeout(() => playerApi.loadVideoById(videoId), 200);
      });
      history.pushState({}, "", "/watch?v=host-menu-test");
    });

    const navigationResult = await extensionPage.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        url: "https://music.youtube.com/*",
      });
      if (!tab?.id) throw new Error("YouTube Music tab was not found.");
      return chrome.tabs.sendMessage(tab.id, {
        type: "content.applyPlayback",
        playback: {
          track: { videoId: "party-spa-navigation" },
          paused: true,
          positionSeconds: 12,
          effectiveAtMs: Date.now(),
        },
      });
    });

    expect(navigationResult).toEqual({ ok: true, data: "applied" });
    await expect(musicPage).toHaveURL(/watch\?v=party-spa-navigation/);
    await expect(
      musicPage.locator('[data-party-navigation-marker="preserved"]'),
    ).toHaveCount(1);

    await musicPage.evaluate(() => {
      const app = document.querySelector("ytmusic-app") as HTMLElement & {
        playerApi?: {
          currentVideoId?: string;
          currentTitle?: string;
          currentArtist?: string;
        };
      };
      if (app.playerApi) {
        app.playerApi.currentVideoId = "native-auto-next";
        app.playerApi.currentTitle = "Native Auto Next";
        app.playerApi.currentArtist = "Native Artist";
      }
    });
    const actualPlayerPlayback = await extensionPage.evaluate(async () => {
      const [tab] = await chrome.tabs.query({
        url: "https://music.youtube.com/*",
      });
      if (!tab?.id) throw new Error("YouTube Music tab was not found.");
      return chrome.tabs.sendMessage(tab.id, {
        type: "content.getPlayback",
      });
    });

    expect(actualPlayerPlayback.data.track.videoId).toBe("native-auto-next");
    expect(actualPlayerPlayback.data.track.title).toBe("Native Auto Next");
    expect(actualPlayerPlayback.data.track.artist).toBe("Native Artist");
    await expect(musicPage).toHaveURL(/watch\?v=party-spa-navigation/);

    await extensionPage
      .getByRole("button", { name: "Open room menu" })
      .click();
    await extensionPage.getByRole("menuitem", { name: "Leave party" }).click();
    await expect(
      extensionPage.getByRole("button", { name: "Create party" }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("injects Add to party queue for guests via MAIN-world Polymer rows, right-click reused popups, and permission updates", async () => {
  const hostRoom = await createTestParty("Menu Host", {
    track: { videoId: "seedSong001", title: "Seed Song", artist: "Seed Artist" },
    paused: true,
    positionSeconds: 0,
    effectiveAtMs: Date.now(),
  });
  const hostClient = await PartyTestClient.connect({
    roomId: hostRoom.roomId,
    participantId: hostRoom.participantId,
    participantToken: hostRoom.participantToken,
    displayName: "Menu Host",
  });
  const initialHostSnapshot = await hostClient.waitFor(
    (message): message is Extract<typeof message, { type: "room.snapshot" }> =>
      message.type === "room.snapshot",
  );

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
    let serviceWorker = context.serviceWorkers()[0];
    if (!serviceWorker) serviceWorker = await context.waitForEvent("serviceworker");
    const extensionId = new URL(serviceWorker.url()).host;

    const musicPage = await context.newPage();
    await musicPage.goto("https://music.youtube.com/", {
      waitUntil: "domcontentloaded",
    });

    const extensionPage = await context.newPage();
    await extensionPage.goto(`chrome-extension://${extensionId}/sidepanel.html`);

    // Wait for content script readiness before joining as guest.
    await expect
      .poll(async () =>
        extensionPage.evaluate(async () => {
          const [tab] = await chrome.tabs.query({
            url: "https://music.youtube.com/*",
          });
          if (!tab?.id) return false;
          try {
            const res = await chrome.tabs.sendMessage(tab.id, {
              type: "content.getDiagnostics",
            });
            return Boolean(res?.ok);
          } catch {
            return false;
          }
        }),
      )
      .toBe(true);

    // Join the host's room as a guest.
    await extensionPage.getByLabel("Party invite code").fill(hostRoom.inviteCode);
    await extensionPage.getByRole("button", { name: "Join", exact: true }).click();
    await expect(
      extensionPage.getByText("Seed Song", { exact: true }),
    ).toBeVisible();

    // 1. Up Next / Album-style row with NO watch?v= link, lh3.googleusercontent.com
    //    thumbnail, MAIN-world Polymer .data, and localized ⋮ menu button inside
    //    ytmusic-menu-renderer.
    await musicPage.evaluate(() => {
      const row = document.createElement("ytmusic-player-queue-item");
      row.setAttribute("data-guest-polymer-row", "");
      (row as HTMLElement & { data?: unknown }).data = {
        playlistPanelVideoRenderer: {
          videoId: "guestPoly01",
        },
      };
      const img = document.createElement("img");
      img.src = "https://lh3.googleusercontent.com/example-album-art=w120-h120";
      const title = document.createElement("yt-formatted-string");
      title.className = "song-title";
      title.textContent = "Polymer Queue Track";
      const artist = document.createElement("yt-formatted-string");
      artist.className = "byline";
      artist.textContent = "Polymer Artist";
      const menuRenderer = document.createElement("ytmusic-menu-renderer");
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.setAttribute("aria-label", "Menú de acciones");
      menuRenderer.append(trigger);
      row.append(img, title, artist, menuRenderer);
      document.body.append(row);

      // Mount popup immediately so async MAIN-world resolution must inject
      // into an already-visible popup via selection subscription.
      const popup = document.createElement("ytmusic-menu-popup-renderer");
      const list = document.createElement("yt-list-view-model");
      popup.append(list);
      document.body.append(popup);

      trigger.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          composed: true,
          button: 0,
        }),
      );
    });

    const polymerAction = musicPage
      .locator('[data-ytm-party-menu-action][data-ytm-party-track-id="guestPoly01"]')
      .locator("button");
    await expect(polymerAction).toBeEnabled();
    await expect(polymerAction).toContainText("Polymer Artist");
    await polymerAction.click();
    await expect(polymerAction).toContainText("Added");

    // Verify the host received the guest's queued song.
    const hostAfterAdd = await hostClient.waitFor(
      (message): message is Extract<typeof message, { type: "room.snapshot" }> =>
        message.type === "room.snapshot" &&
        message.state.queue.some((item) => item.track.videoId === "guestPoly01"),
    );

    // 2. Right-click (contextmenu) on a song row when YouTube Music REUSES an
    //    existing hidden tp-yt-iron-dropdown popup by toggling aria-hidden/style.
    await musicPage.evaluate(() => {
      document.querySelector("ytmusic-menu-popup-renderer")?.remove();
      document.querySelector("[data-guest-polymer-row]")?.remove();

      const dropdown = document.createElement("tp-yt-iron-dropdown");
      dropdown.setAttribute("data-reused-dropdown", "");
      dropdown.setAttribute("aria-hidden", "true");
      dropdown.style.display = "none";
      const popup = document.createElement("ytmusic-menu-popup-renderer");
      const listbox = document.createElement("tp-yt-paper-listbox");
      listbox.id = "items";
      popup.append(listbox);
      dropdown.append(popup);
      document.body.append(dropdown);

      const row = document.createElement("ytmusic-responsive-list-item-renderer");
      row.setAttribute("data-guest-rightclick-row", "");
      const link = document.createElement("a");
      link.href = "/watch?v=guestCtx02";
      link.className = "title";
      link.textContent = "Right Click Track";
      row.append(link);
      document.body.append(row);

      link.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          composed: true,
          button: 2,
        }),
      );
      window.setTimeout(() => {
        dropdown.removeAttribute("aria-hidden");
        dropdown.style.display = "block";
      }, 80);
    });

    const contextAction = musicPage
      .locator('[data-ytm-party-menu-action][data-ytm-party-track-id="guestCtx02"]')
      .locator("button");
    await expect(contextAction).toBeEnabled();

    // 3. Host disables guest queue additions -> action MUST still appear for
    //    the guest, disabled with an explicit explanation.
    hostClient.send({
      type: "permissions.update",
      operationId: "disable-guest-add",
      expectedRevision: hostAfterAdd.state.revision,
      permissions: {
        ...initialHostSnapshot.state.permissions,
        guestsCanAddToQueue: false,
      },
    });
    await hostClient.waitFor(
      (message): message is Extract<typeof message, { type: "room.snapshot" }> =>
        message.type === "room.snapshot" &&
        message.state.permissions.guestsCanAddToQueue === false,
    );

    // Wait for guest extension state to observe the updated permission, then reopen menu.
    await expect
      .poll(async () =>
        extensionPage.evaluate(async () => {
          const res = await chrome.runtime.sendMessage({ type: "party.getState" });
          return res?.data?.state?.permissions?.guestsCanAddToQueue;
        }),
      )
      .toBe(false);

    await musicPage.evaluate(() => {
      const link = document.querySelector<HTMLAnchorElement>(
        "[data-guest-rightclick-row] a",
      )!;
      link.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          composed: true,
          button: 2,
        }),
      );
    });

    const disabledGuestAction = musicPage
      .locator('[data-ytm-party-menu-action][data-ytm-party-track-id="guestCtx02"]')
      .locator("button");
    await expect(disabledGuestAction).toBeDisabled();
    await expect(disabledGuestAction).toContainText(
      "The host has disabled guest queue additions.",
    );

    // Cleanly leave the party from guest UI.
    await extensionPage
      .getByRole("button", { name: "Open room menu" })
      .click();
    await extensionPage.getByRole("menuitem", { name: "Leave party" }).click();
    await expect(
      extensionPage.getByRole("button", { name: "Create party" }),
    ).toBeVisible();
  } finally {
    hostClient.close();
    await context.close();
  }
});
