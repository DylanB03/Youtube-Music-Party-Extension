import { browser } from "./browser";
import { resolveQueueAccess } from "./queue-access";
import type { SessionView } from "./session-types";

const ADD_TO_QUEUE_MENU_ID = "add-to-party-queue";

/**
 * Registers the context menu click handler synchronously at service-worker
 * top-level so Chrome MV3 never drops a click that wakes a sleeping worker.
 */
export function bindPartyContextMenuListener(
  onAddRequested: (tabId?: number) => Promise<void>,
): void {
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== ADD_TO_QUEUE_MENU_ID) return;
    void onAddRequested(tab?.id).catch(() => undefined);
  });
}

export async function ensurePartyContextMenu(): Promise<void> {
  try {
    await browser.contextMenus.create({
      id: ADD_TO_QUEUE_MENU_ID,
      title: "Add to party queue",
      contexts: ["link", "page", "selection"],
      documentUrlPatterns: ["https://music.youtube.com/*"],
      enabled: false,
    });
  } catch {
    // Menu item already exists from a prior service-worker lifecycle.
  }
}

export async function updatePartyContextMenu(view: SessionView): Promise<void> {
  const access = resolveQueueAccess(view);
  const title = access.allowed
    ? "Add to party queue"
    : `Add to party queue - ${access.reason ?? "Unavailable"}`;

  try {
    await browser.contextMenus.update(ADD_TO_QUEUE_MENU_ID, {
      enabled: access.allowed,
      title,
    });
  } catch {
    await ensurePartyContextMenu();
    try {
      await browser.contextMenus.update(ADD_TO_QUEUE_MENU_ID, {
        enabled: access.allowed,
        title,
      });
    } catch {
      // Ignore transient startup races.
    }
  }
}
