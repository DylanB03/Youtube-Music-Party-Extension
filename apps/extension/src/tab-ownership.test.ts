import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, LocalPlaybackState, PartyRoomState } from "@ytm-party/shared";
import { PartyController } from "./party-controller";
import { SessionStorage } from "./session-storage";
import { YouTubeMusicTabGateway } from "./tab-gateway";
import type { MutationMessage, StoredSession } from "./session-types";

const { browser } = vi.hoisted(() => ({ browser: {
  tabs: { get: vi.fn(), query: vi.fn(), sendMessage: vi.fn() },
  storage: {
    local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
    session: { get: vi.fn(), set: vi.fn(), remove: vi.fn() },
  },
} }));
vi.mock("./browser", () => ({ browser }));

const credentials: StoredSession = {
  roomId: "room", participantId: "host", participantToken: "synthetic", displayName: "Host",
  localSyncStatus: "in_sync", partyTabId: 7,
};
const local = (paused = false): LocalPlaybackState => ({
  track: { videoId: "current" }, paused, positionSeconds: 12, buffering: false,
});
const room = (): PartyRoomState => ({
  roomId: "room", revision: 2, hostParticipantId: "host", inviteCode: "ABC123",
  permissions: { guestsCanSkip: true, guestsCanAddToQueue: true, guestsCanRemoveFromQueue: false },
  playback: { ...local(), effectiveAtMs: Date.now() }, queue: [], participants: [],
});

describe("party tab ownership", () => {
  let controller: PartyController | undefined;
  let pages: Map<number, LocalPlaybackState>;
  let active: number;
  let localValues: Record<string, unknown>;
  let sessionValues: Record<string, unknown>;
  beforeEach(() => {
    vi.clearAllMocks();
    pages = new Map([[7, local()], [99, { ...local(), track: { videoId: "unrelated" } }]]);
    active = 7;
    localValues = {};
    sessionValues = {};
    browser.storage.local.get.mockImplementation(async () => localValues);
    browser.storage.local.set.mockImplementation(async (values) => { Object.assign(localValues, values); });
    browser.storage.local.remove.mockImplementation(async (key) => { delete localValues[key]; });
    browser.storage.session.get.mockImplementation(async () => sessionValues);
    browser.storage.session.set.mockImplementation(async (values) => { Object.assign(sessionValues, values); });
    browser.storage.session.remove.mockImplementation(async (key) => { delete sessionValues[key]; });
    browser.tabs.get.mockImplementation(async (id) => {
      if (!pages.has(id)) throw new Error("Missing tab");
      return { id, url: "https://music.youtube.com/" };
    });
    browser.tabs.query.mockImplementation(async (query) => (query.active ? [active] : [...pages.keys()])
      .filter((id) => pages.has(id)).map((id) => ({ id, url: "https://music.youtube.com/" })));
    browser.tabs.sendMessage.mockImplementation(async (id, message) => {
      if (!pages.has(id)) throw new Error("Missing tab");
      if (message.type === "content.applyPlayback") {
        pages.set(id, { ...message.playback, buffering: false });
        return { ok: true, data: "applied" };
      }
      return { ok: true, data: pages.get(id) };
    });
  });
  afterEach(async () => { await controller?.leaveParty(); controller = undefined; });

  async function restore() {
    const sent: ClientMessage[] = [];
    let snapshot: (state: PartyRoomState) => void = () => {};
    const connection = {
      clockOffsetMs: 0, connect() {}, disconnect() {},
      onSnapshot(listener: typeof snapshot) { snapshot = listener; return () => {}; },
      onError() { return () => {}; }, onConnectionState() { return () => {}; },
      send(message: ClientMessage) { sent.push(message); },
      async sendOperation(message: MutationMessage) {
        sent.push(message);
        return { type: "operation.result" as const, operationId: message.operationId, accepted: true, revision: message.expectedRevision + 1 };
      },
    };
    controller = new PartyController({
      async createRoom() { throw new Error("unused"); }, async joinRoom() { throw new Error("unused"); }, async leaveRoom() {},
    }, new SessionStorage(), new YouTubeMusicTabGateway(), () => connection, () => {});
    await controller.initialize();
    snapshot(room());
    await vi.waitFor(() => expect(controller!.getView().state?.revision).toBe(2));
    return sent;
  }

  it("preserves the bound tab across worker restoration, ignoring another tab reporting first", async () => {
    await new SessionStorage().save(credentials);
    active = 99;
    const sent = await restore();
    await controller!.handleLocalPlaybackEvent({ type: "local.progress", playback: pages.get(99)! }, 99);
    expect(pages.get(99)!.track!.videoId).toBe("unrelated");
    await controller!.handleLocalPlaybackEvent({ type: "local.pause", playback: local(true) }, 99);
    expect(sent.filter((message) => message.type === "playback.host_state")).toHaveLength(0);
    await controller!.handleLocalPlaybackEvent({ type: "local.pause", playback: local(true) }, 7);
    expect(sent.filter((message) => message.type === "playback.host_state")).toHaveLength(1);
  });

  it("rebinds commands AND events on explicit Rejoin after the original tab closes", async () => {
    await new SessionStorage().save(credentials);
    const sent = await restore();
    pages.delete(7);
    active = 99;
    await controller!.handleContentReady(99);
    expect(pages.get(99)!.track!.videoId).toBe("unrelated");
    expect((await controller!.joinPlayback()).localSyncStatus).toBe("in_sync");
    expect((await new SessionStorage().load())!.partyTabId).toBe(99);
    await controller!.handleLocalPlaybackEvent({ type: "local.pause", playback: local(true) }, 99);
    expect(sent.some((message) => message.type === "playback.host_state")).toBe(true);
    await controller!.handleLocalPlaybackEvent({ type: "local.ended", playback: { ...local(true), positionSeconds: 180, durationSeconds: 180 } }, 99);
    expect(sent.some((message) => message.type === "playback.skip")).toBe(true);
  });

  it.each(["browser restart", "closed tab", "legacy session"])("requires explicit playback selection after %s", async (scenario) => {
    await new SessionStorage().save(credentials);
    if (scenario === "closed tab") pages.delete(7);
    else sessionValues = {};
    active = 99;
    await restore();
    expect(controller!.getView().localSyncStatus).toBe("ready_to_join");
    await controller!.handleLocalPlaybackEvent({ type: "local.progress", playback: pages.get(99)! }, 99);
    expect(pages.get(99)!.track!.videoId).toBe("unrelated");
    await controller!.joinPlayback();
    expect(pages.get(99)!.track!.videoId).toBe("current");
  });

  it("does not silently redirect a bound command when the tab closes or leaves Music", async () => {
    const gateway = new YouTubeMusicTabGateway();
    pages.delete(7);
    await expect(gateway.applyPlayback(room().playback, 7)).rejects.toThrow("Rejoin");
    browser.tabs.get.mockResolvedValueOnce({ id: 7, url: "https://example.com/" });
    await expect(gateway.getPlayback(7)).rejects.toThrow("Rejoin");
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps tab IDs out of persistent credentials and rejects another session's binding", async () => {
    const storage = new SessionStorage();
    await storage.save(credentials);
    expect(localValues["ytm-party-session"]).not.toHaveProperty("partyTabId");
    sessionValues["ytm-party-tab"] = { roomId: "different", participantId: "host", partyTabId: 99 };
    expect((await storage.load())!.partyTabId).toBeNull();
    await storage.clear();
    expect(await storage.load()).toBeNull();
    expect(sessionValues).toEqual({});
  });

  it.each(["rebind", "leave"])("does not let a delayed save overwrite a newer %s", async (action) => {
    const storage = new SessionStorage();
    let release!: () => void;
    browser.storage.local.set.mockImplementationOnce(async (values) => {
      Object.assign(localValues, values);
      await new Promise<void>((resolve) => { release = resolve; });
    });
    const old = storage.save(credentials);
    await vi.waitFor(() => expect(release).toBeDefined());
    const latest = action === "rebind" ? storage.save({ ...credentials, partyTabId: 99 }) : storage.clear();
    await Promise.resolve();
    await Promise.resolve();
    release();
    await Promise.all([old, latest]);
    if (action === "rebind") expect((await storage.load())!.partyTabId).toBe(99);
    else {
      expect(await storage.load()).toBeNull();
      expect(sessionValues).toEqual({});
    }
  });

  it("does not dispatch playback if cancelled during tab lookup", async () => {
    const cancellation = new AbortController();
    let resolve!: (tab: object) => void;
    browser.tabs.get.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const applying = new YouTubeMusicTabGateway().applyPlayback(room().playback, 7, cancellation.signal);
    const rejected = expect(applying).rejects.toMatchObject({ name: "AbortError" });
    cancellation.abort();
    await rejected;
    resolve({ id: 7, url: "https://music.youtube.com/" });
    await Promise.resolve();
    expect(browser.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("cancels the exact dispatched command and awaits its acknowledgment", async () => {
    let acknowledge!: () => void;
    browser.tabs.sendMessage.mockImplementation((_id, message) => message.type === "content.cancelPlayback"
      ? new Promise((resolve) => { acknowledge = () => resolve({ ok: true, data: null }); })
      : new Promise(() => {}));
    const cancellation = new AbortController();
    const applying = new YouTubeMusicTabGateway().applyPlayback(room().playback, 7, cancellation.signal);
    let settled = false;
    const rejected = expect(applying.finally(() => { settled = true; })).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(browser.tabs.sendMessage).toHaveBeenCalledOnce());
    const commandId = browser.tabs.sendMessage.mock.calls[0]![1].commandId;
    pages.delete(7);
    active = 99;
    cancellation.abort();
    await Promise.resolve();
    expect(browser.tabs.sendMessage).toHaveBeenLastCalledWith(7, { type: "content.cancelPlayback", commandId });
    expect(settled).toBe(false);
    acknowledge();
    await rejected;
  });
});
