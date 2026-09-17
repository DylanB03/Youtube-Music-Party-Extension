import { browser } from "./browser";
import type { StoredSession } from "./session-types";

const SESSION_STORAGE_KEY = "ytm-party-session";
const TAB_BINDING_KEY = "ytm-party-tab";

export class SessionStorage {
  private writes: Promise<void> = Promise.resolve();

  async load(): Promise<StoredSession | null> {
    await this.writes;
    const stored = await browser.storage.local.get(SESSION_STORAGE_KEY);
    const session = stored[SESSION_STORAGE_KEY] as StoredSession | undefined;
    if (!session?.roomId || !session.participantId || !session.participantToken) {
      return null;
    }
    // Tab IDs survive worker restarts, but not browser restarts. Keep the
    // binding in session storage rather than restoring a recycled local ID.
    const bindings = await browser.storage.session.get(TAB_BINDING_KEY);
    const binding = bindings[TAB_BINDING_KEY] as Partial<StoredSession> | undefined;
    const partyTabId = binding?.roomId === session.roomId &&
      binding.participantId === session.participantId &&
      Number.isInteger(binding.partyTabId) && Number(binding.partyTabId) > 0
      ? binding.partyTabId : null;
    return { ...session, partyTabId };
  }

  save(session: StoredSession): Promise<void> {
    const { partyTabId, ...credentials } = session;
    return this.write(async () => {
      await browser.storage.local.set({
        [SESSION_STORAGE_KEY]: credentials,
      });
      await browser.storage.session.set({
        [TAB_BINDING_KEY]: {
          roomId: credentials.roomId,
          participantId: credentials.participantId,
          partyTabId: partyTabId ?? null,
        },
      });
    });
  }

  clear(): Promise<void> {
    return this.write(async () => {
      await browser.storage.local.remove(SESSION_STORAGE_KEY);
      await browser.storage.session.remove(TAB_BINDING_KEY);
    });
  }

  private write(operation: () => Promise<void>): Promise<void> {
    // Keep the two storage areas ordered across status updates, rebinds and
    // Leave. A late callback must not restore the previous tab binding.
    const result = this.writes.then(operation);
    this.writes = result.catch(() => undefined);
    return result;
  }
}
