import { browser } from "./browser";

const PANEL_PATH = "sidepanel.html";

export function isYouTubeMusicTab(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === "https://music.youtube.com";
  } catch {
    return false;
  }
}

async function applyPanelOptionsForTab(
  tabId: number,
  url: string | undefined,
): Promise<void> {
  try {
    await browser.sidePanel.setOptions(
      isYouTubeMusicTab(url)
        ? { tabId, path: PANEL_PATH, enabled: true }
        : { tabId, enabled: false },
    );
  } catch {
    // The tab may have closed between the lookup and this call; ignore.
  }
}

/**
 * Attaches tab listeners synchronously at service-worker startup so tab switch
 * or navigation events waking the worker are never missed.
 */
export function installSidePanelGating(): void {
  browser.tabs.onActivated.addListener((activeInfo) => {
    void (async () => {
      try {
        const tab = await browser.tabs.get(activeInfo.tabId);
        await applyPanelOptionsForTab(activeInfo.tabId, tab.url);
      } catch {
        // Tab lookup failed (closed/restricted); nothing to gate.
      }
    })();
  });

  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== "complete" && changeInfo.url === undefined) return;
    void applyPanelOptionsForTab(tabId, tab.url);
  });

  void initializeGating();
}

async function initializeGating(): Promise<void> {
  try {
    const tabs = await browser.tabs.query({});
    await Promise.all(
      tabs.map((tab) =>
        tab.id === undefined
          ? Promise.resolve()
          : applyPanelOptionsForTab(tab.id, tab.url),
      ),
    );
  } catch {
    // Querying tabs failed; gating will still apply on the next tab event.
  }
}
