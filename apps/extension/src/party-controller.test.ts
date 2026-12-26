import { describe, expect, it, vi } from "vitest";
import type {
  ClientMessage,
  LocalPlaybackState,
  PartyPlaybackState,
  PartyRoomState,
  SyncStatus,
  Track,
} from "@ytm-party/shared";
import { currentPlaybackPositionSeconds } from "@ytm-party/shared";
import { PartyController } from "./party-controller";
import { PartyApiError } from "./party-api";
import type {
  ConnectionState,
  MutationMessage,
  OperationResult,
  PartyConnection,
  SessionView,
  StoredSession,
} from "./session-types";

class FakeConnection implements PartyConnection {
  clockOffsetMs = 0;
  sent: ClientMessage[] = [];
  disconnects = 0;
  failOperations = false;
  snapshotOnSkip: PartyRoomState | null = null;
  snapshotOnHostRequeue: PartyRoomState | null = null;
  private snapshotListener: ((state: PartyRoomState) => void) | null = null;
  private connectionStateListener: ((state: ConnectionState) => void) | null = null;

  connect(): void {}

  disconnect(): void {
    this.disconnects += 1;
  }

  onSnapshot(listener: (state: PartyRoomState) => void): () => void {
    this.snapshotListener = listener;
    return () => {
      this.snapshotListener = null;
    };
  }

  onError(): () => void {
    return () => undefined;
  }

  onConnectionState(listener: (state: ConnectionState) => void): () => void {
    this.connectionStateListener = listener;
    listener("connected");
    return () => {
      this.connectionStateListener = null;
    };
  }

  send(message: ClientMessage): void {
    this.sent.push(message);
  }

  async sendOperation(message: MutationMessage): Promise<OperationResult> {
    if (this.failOperations) throw new Error("Party operation failed");
    this.sent.push(message);
    // Mirror the backend, which broadcasts the new snapshot before the
    // operation result so the client has fresh canonical state when the
    // mutation promise resolves.
    if (message.type === "playback.skip" && this.snapshotOnSkip) {
      this.snapshotListener?.(this.snapshotOnSkip);
    }
    if (message.type === "playback.host_requeue" && this.snapshotOnHostRequeue) {
      this.snapshotListener?.(this.snapshotOnHostRequeue);
    }
    return {
      type: "operation.result",
      operationId: message.operationId,
      accepted: true,
      revision: message.expectedRevision + 1,
    };
  }

  emitSnapshot(state: PartyRoomState): void {
    this.snapshotListener?.(state);
  }

  emitConnectionState(state: ConnectionState): void {
    this.connectionStateListener?.(state);
  }
}

class FakeStorage {
  saved: StoredSession | null;

  constructor(saved: StoredSession | null) {
    this.saved = saved ? { partyTabId: 7, ...saved } : null;
  }

  async load(): Promise<StoredSession | null> {
    return this.saved;
  }

  async save(session: StoredSession): Promise<void> {
    this.saved = session;
  }

  async clear(): Promise<void> {
    this.saved = null;
  }
}

class FakeTabs {
  applied: PartyPlaybackState[] = [];
  rateAdjustments: Array<{ playbackRate: number; durationMs: number }> = [];
  failApply = false;
  failAfterApply = false;
  positionOffsetSeconds = 0;
  applicationResult: "applied" | "navigating" = "applied";
  activePartyTabId: number | null = 7;
  playback: LocalPlaybackState = {
    track: { videoId: "old-track" },
    paused: true,
    positionSeconds: 0,
    buffering: false,
  };

  async getPlayback(): Promise<LocalPlaybackState> {
    return this.playback;
  }

  async applyPlayback(
    playback: PartyPlaybackState,
  ): Promise<"applied" | "navigating"> {
    if (this.failApply) throw new Error("Tab stalled");
    this.applied.push(playback);
    if (this.applicationResult === "applied") {
      this.playback = {
        track: playback.track,
        paused: playback.paused,
        positionSeconds:
          currentPlaybackPositionSeconds(playback, Date.now()) +
          this.positionOffsetSeconds,
        buffering: false,
      };
    }
    if (this.failAfterApply) throw new Error("Tab reported a late failure");
    return this.applicationResult;
  }

  async adjustPlaybackRate(
    playbackRate: number,
    durationMs: number,
  ): Promise<void> {
    this.rateAdjustments.push({ playbackRate, durationMs });
    this.playback = { ...this.playback, playbackRate };
  }

  async getContextSong(): Promise<Track | null> {
    return null;
  }

  async resolvePartyTabId(preferredTabId?: number): Promise<number | null> {
    return preferredTabId ?? this.activePartyTabId;
  }
}

function roomState(): PartyRoomState {
  return {
    roomId: "room",
    revision: 2,
    hostParticipantId: "host",
    inviteCode: "ABC123",
    permissions: {
      guestsCanSkip: true,
      guestsCanAddToQueue: true,
      guestsCanRemoveFromQueue: false,
    },
    playback: {
      track: { videoId: "current-track" },
      paused: false,
      positionSeconds: 10,
      effectiveAtMs: Date.now(),
    },
    queue: [],
    participants: [],
  };
}

async function createGuestController(
  localSyncStatus: SyncStatus = "in_sync",
): Promise<{
  controller: PartyController;
  connection: FakeConnection;
  tabs: FakeTabs;
  views: SessionView[];
}> {
  const credentials: StoredSession = {
    roomId: "room",
    participantId: "guest",
    participantToken: "token",
    displayName: "Guest",
    localSyncStatus,
  };
  const connection = new FakeConnection();
  const tabs = new FakeTabs();
  const views: SessionView[] = [];
  const controller = new PartyController(
    {
      async createRoom() {
        throw new Error("Not used");
      },
      async joinRoom() {
        throw new Error("Not used");
      },
      async leaveRoom() {
        throw new Error("Not used");
      },
    },
    new FakeStorage(credentials),
    tabs,
    () => connection,
    (view) => views.push(view),
  );
  await controller.initialize();
  connection.emitSnapshot(roomState());
  await flushControllerWork();
  return { controller, connection, tabs, views };
}

async function createHostController(): Promise<{
  controller: PartyController;
  connection: FakeConnection;
  tabs: FakeTabs;
}> {
  const credentials: StoredSession = {
    roomId: "room",
    participantId: "host",
    participantToken: "token",
    displayName: "Host",
    localSyncStatus: "in_sync",
  };
  const connection = new FakeConnection();
  const tabs = new FakeTabs();
  const controller = new PartyController(
    {
      async createRoom() {
        throw new Error("Not used");
      },
      async joinRoom() {
        throw new Error("Not used");
      },
      async leaveRoom() {
        throw new Error("Not used");
      },
    },
    new FakeStorage(credentials),
    tabs,
    () => connection,
    () => undefined,
  );
  await controller.initialize();
  connection.emitSnapshot(roomState());
  await flushControllerWork();
  return { controller, connection, tabs };
}

async function flushControllerWork(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("party controller orchestration", () => {
  it.each(["leave", "join"])("does not restore an old session after a newer %s action", async (action) => {
    const old: StoredSession = { roomId: "old", participantId: "guest", participantToken: "token", displayName: "Guest", localSyncStatus: "ready_to_join" };
    const storage = new FakeStorage(old);
    let finishLoad!: (saved: StoredSession) => void;
    vi.spyOn(storage, "load").mockImplementation(() => new Promise((resolve) => { finishLoad = resolve; }));
    const connection = new FakeConnection();
    const controller = new PartyController({
      createRoom: vi.fn(), leaveRoom: vi.fn(async () => undefined),
      joinRoom: vi.fn(async () => ({ roomId: "new", participantId: "guest-new", participantToken: "new-token", inviteCode: "NEW123" })),
    }, storage, new FakeTabs(), () => connection, () => undefined);
    const initializing = controller.initialize();
    if (action === "leave") await controller.leaveParty();
    else await controller.joinParty("NEW123", "Guest");
    finishLoad(old);
    await initializing;
    expect(controller.getView().roomId).toBe(action === "leave" ? null : "new");
    expect(storage.saved?.roomId ?? null).toBe(action === "leave" ? null : "new");
    await controller.leaveParty();
  });

  it("does not join playback just because a guest's advertisement ends", async () => {
    const { controller, tabs } = await createGuestController("ready_to_join");
    await controller.handleLocalPlaybackEvent({
      type: "local.interruption",
      playback: { ...tabs.playback, interruption: "advertisement" },
    });
    await controller.handleLocalPlaybackEvent({ type: "local.progress", playback: tabs.playback });
    expect(tabs.applied).toEqual([]);
    expect(controller.getView().localSyncStatus).toBe("ready_to_join");
  });

  it("does not acknowledge a new preparation from an older track's completion", async () => {
    const { controller, connection, tabs } = await createGuestController();
    const originalApply = tabs.applyPlayback.bind(tabs);
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    vi.spyOn(tabs, "applyPlayback")
      .mockImplementationOnce(async (playback) => {
        await new Promise<void>((resolve) => { releaseOld = resolve; });
        return originalApply(playback);
      })
      .mockImplementationOnce(async (playback) => {
        await new Promise<void>((resolve) => { releaseNew = resolve; });
        return originalApply(playback);
      });
    const prepare = (id: string): PartyRoomState => ({
      ...roomState(),
      playback: { track: { videoId: id }, paused: true, positionSeconds: 0, effectiveAtMs: Date.now(), playbackId: id },
      playbackPreparation: { playbackId: id, deadlineAtMs: Date.now() + 8_000, eligibleParticipantIds: ["guest"], readyParticipantIds: [] },
    });
    connection.sent = [];
    connection.emitSnapshot(prepare("old"));
    await flushControllerWork();
    connection.emitSnapshot(prepare("new"));
    await flushControllerWork();
    releaseOld();
    await flushControllerWork();
    await flushControllerWork();
    expect(connection.sent).not.toContainEqual({ type: "playback.ready", playbackId: "new" });
    releaseNew();
    await flushControllerWork();
    await flushControllerWork();
    expect(connection.sent).toContainEqual({ type: "playback.ready", playbackId: "new" });
    await controller.leaveParty();
  });

  it("does not let a guest track-ended event advance the shared queue", async () => {
    const { controller, connection } = await createGuestController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 200,
        buffering: false,
      },
    });

    expect(connection.sent).toEqual([]);
  });

  it("keeps explicit permitted guest skip wired to the backend", async () => {
    const { controller, connection } = await createGuestController();
    connection.sent = [];

    await controller.skip();

    expect(connection.sent).toEqual([
      {
        type: "playback.skip",
        operationId: expect.any(String),
        expectedRevision: 2,
      },
    ]);
  });

  it("notifies the backend leave endpoint before clearing a local leave", async () => {
    const credentials: StoredSession = {
      roomId: "room",
      participantId: "guest",
      participantToken: "token",
      displayName: "Guest",
      localSyncStatus: "in_sync",
    };
    const connection = new FakeConnection();
    const storage = new FakeStorage(credentials);
    const leaveCalls: Array<Pick<StoredSession, "roomId" | "participantId" | "participantToken">> = [];
    const controller = new PartyController(
      {
        async createRoom() {
          throw new Error("Not used");
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom(roomId, participantId, participantToken) {
          leaveCalls.push({ roomId, participantId, participantToken });
        },
      },
      storage,
      new FakeTabs(),
      () => connection,
      () => undefined,
    );
    await controller.initialize();
    connection.emitSnapshot(roomState());

    const view = await controller.leaveParty();

    expect(leaveCalls).toEqual([
      {
        roomId: "room",
        participantId: "guest",
        participantToken: "token",
      },
    ]);
    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({ type: "participant.leave" }),
    );
    expect(connection.disconnects).toBe(1);
    expect(storage.saved).toBeNull();
    expect(view.localSyncStatus).toBe("not_joined");
  });

  it("clears the local session if the leave endpoint cannot be reached", async () => {
    const credentials: StoredSession = {
      roomId: "room",
      participantId: "guest",
      participantToken: "token",
      displayName: "Guest",
      localSyncStatus: "in_sync",
    };
    const connection = new FakeConnection();
    const storage = new FakeStorage(credentials);
    const controller = new PartyController(
      {
        async createRoom() {
          throw new Error("Not used");
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          throw new Error("Network failed");
        },
      },
      storage,
      new FakeTabs(),
      () => connection,
      () => undefined,
    );
    await controller.initialize();
    connection.emitSnapshot(roomState());

    await controller.leaveParty();

    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({ type: "participant.leave" }),
    );
    expect(connection.disconnects).toBe(1);
    expect(storage.saved).toBeNull();
    expect(controller.getView().localSyncStatus).toBe("not_joined");
  });

  it("still leaves locally when the backend is missing the leave endpoint", async () => {
    const credentials: StoredSession = {
      roomId: "room",
      participantId: "guest",
      participantToken: "token",
      displayName: "Guest",
      localSyncStatus: "in_sync",
    };
    const connection = new FakeConnection();
    const storage = new FakeStorage(credentials);
    const controller = new PartyController(
      {
        async createRoom() {
          throw new Error("Not used");
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          throw new PartyApiError(404, "Not found");
        },
      },
      storage,
      new FakeTabs(),
      () => connection,
      () => undefined,
    );
    await controller.initialize();
    connection.emitSnapshot(roomState());

    await controller.leaveParty();

    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({ type: "participant.leave" }),
    );
    expect(connection.disconnects).toBe(1);
    expect(storage.saved).toBeNull();
    expect(controller.getView().localSyncStatus).toBe("not_joined");
  });

  it("does not wait for a permanently hung leave request", async () => {
    const credentials: StoredSession = {
      roomId: "room",
      participantId: "guest",
      participantToken: "token",
      displayName: "Guest",
      localSyncStatus: "reconnecting",
    };
    const connection = new FakeConnection();
    const storage = new FakeStorage(credentials);
    const controller = new PartyController(
      {
        async createRoom() {
          throw new Error("Not used");
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          await new Promise<never>(() => undefined);
        },
      },
      storage,
      new FakeTabs(),
      () => connection,
      () => undefined,
    );
    await controller.initialize();

    const view = await controller.leaveParty();

    expect(view.localSyncStatus).toBe("not_joined");
    expect(view.roomId).toBeNull();
    expect(connection.disconnects).toBe(1);
    expect(storage.saved).toBeNull();
  });

  it("lets a guest Resume button rejoin playback instead of skipping the queue", async () => {
    const credentials: StoredSession = {
      roomId: "room",
      participantId: "guest",
      participantToken: "token",
      displayName: "Guest",
      localSyncStatus: "ready_to_resume",
    };
    const connection = new FakeConnection();
    const tabs = new FakeTabs();
    const controller = new PartyController(
      {
        async createRoom() {
          throw new Error("Not used");
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          throw new Error("Not used");
        },
      },
      new FakeStorage(credentials),
      tabs,
      () => connection,
      () => undefined,
    );
    await controller.initialize();
    connection.emitSnapshot(roomState());
    await flushControllerWork();
    connection.sent = [];

    await controller.resumePlayback();

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("current-track");
    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(0);
    expect(controller.getView().localSyncStatus).toBe("in_sync");
  });

  it("reports a failed manual rejoin instead of claiming the guest is in sync", async () => {
    const { controller, connection, tabs } =
      await createGuestController("ready_to_join");
    tabs.positionOffsetSeconds = 1;
    connection.sent = [];

    await expect(controller.joinPlayback()).rejects.toThrow(
      "The party track loaded, but YouTube Music did not start it in sync.",
    );

    expect(controller.getView().localSyncStatus).toBe("out_of_sync");
    tabs.positionOffsetSeconds = 0;
    const recovered = await controller.joinPlayback();
    expect(recovered.localSyncStatus).toBe("in_sync");
    expect(recovered.lastError).toBeUndefined();
    expect(connection.sent).toContainEqual({
      type: "participant.status",
      syncStatus: "out_of_sync",
    });
  });

  it("reports an unavailable track when a manual rejoin never loads it", async () => {
    const { controller, connection, tabs } =
      await createGuestController("ready_to_join");
    tabs.failApply = true;
    connection.sent = [];

    await expect(controller.joinPlayback()).rejects.toThrow(
      "YouTube Music could not load the party track.",
    );

    expect(controller.getView().localSyncStatus).toBe("track_unavailable");
    expect(connection.sent).toContainEqual({
      type: "participant.status",
      syncStatus: "track_unavailable",
    });
  });

  it("locally corrects guest drift from the monitor without backend status spam", async () => {
    vi.useFakeTimers();
    try {
      const { connection, tabs } = await createGuestController();
      connection.sent = [];
      tabs.applied = [];
      tabs.playback = {
        track: { videoId: "current-track" },
        paused: false,
        positionSeconds: 5,
        buffering: false,
      };

      await vi.advanceTimersByTimeAsync(1_000);
      await flushControllerWork();

      expect(tabs.applied).toHaveLength(1);
      expect(tabs.applied[0]?.track?.videoId).toBe("current-track");
      expect(tabs.applied[0]?.positionSeconds).toBeGreaterThanOrEqual(10);
      expect(connection.sent).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps guest recovery automatic before and after an advertisement", async () => {
    const { controller, connection, tabs } = await createGuestController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: {
        track: { videoId: "wrong-track" },
        paused: false,
        positionSeconds: 2,
        buffering: false,
      },
    });

    expect(controller.getView().localSyncStatus).toBe("in_sync");

    await controller.handleLocalPlaybackEvent({
      type: "local.interruption",
      playback: {
        track: { videoId: "ad-video" },
        paused: false,
        positionSeconds: 3,
        buffering: false,
        interruption: "advertisement",
      },
    });

    tabs.playback = {
      track: { videoId: "ad-video" },
      paused: false,
      positionSeconds: 30,
      buffering: false,
    };

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("current-track");
    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(
      connection.sent.filter(
        (message) =>
          message.type === "participant.status" &&
          message.syncStatus === "in_sync",
      ),
    ).toHaveLength(0);
  });

  it("advances only once for duplicate host ended events", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];
    const endedEvent = {
      type: "local.ended" as const,
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    };

    await controller.handleLocalPlaybackEvent(endedEvent);
    await controller.handleLocalPlaybackEvent(endedEvent);

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);
  });

  it("does not eject the host after one transient canonical playback failure", async () => {
    const { controller, connection, tabs } = await createHostController();
    tabs.failApply = true;
    connection.sent = [];
    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "queued-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };

    connection.emitSnapshot(nextState);
    await flushControllerWork();

    expect(controller.getView()).toMatchObject({
      localSyncStatus: "in_sync",
    });
    expect(
      connection.sent.filter(
        (message) =>
          message.type === "participant.status" &&
          message.syncStatus === "track_unavailable",
      ),
    ).toHaveLength(0);
  });

  it("keeps the host in sync when the correct track readback is briefly imprecise", async () => {
    const { controller, connection, tabs } = await createHostController();
    tabs.positionOffsetSeconds = 1;
    tabs.applied = [];
    connection.sent = [];
    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "queued-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };

    connection.emitSnapshot(nextState);
    await flushControllerWork();

    expect(tabs.applied).toHaveLength(2);
    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({
        type: "participant.status",
        syncStatus: "out_of_sync",
      }),
    );
  });

  it("ignores YouTube Music auto-next host events while party auto-advance is pending", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    });
    await controller.handleLocalPlaybackEvent({
      type: "local.play",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(connection.sent).toEqual([
      {
        type: "playback.skip",
        operationId: expect.any(String),
        expectedRevision: 2,
      },
    ]);
  });

  it("accepts host controls again after the queued canonical track applies", async () => {
    const { controller, connection, tabs } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    });

    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "party-queued-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    connection.emitSnapshot(nextState);
    await flushControllerWork();
    expect(tabs.applied.at(-1)?.track?.videoId).toBe("party-queued-track");

    await controller.handleLocalPlaybackEvent({
      type: "local.pause",
      playback: {
        track: { videoId: "party-queued-track" },
        paused: true,
        positionSeconds: 8,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.host_state"),
    ).toHaveLength(1);
  });

  it("applies empty canonical playback when the queue ends with no next track", async () => {
    const { controller, connection, tabs } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    });

    tabs.playback = {
      track: { videoId: "youtube-auto-next" },
      paused: false,
      positionSeconds: 1,
      buffering: false,
    };
    const emptyState = roomState();
    emptyState.revision = 3;
    emptyState.playback = {
      track: null,
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };

    connection.emitSnapshot(emptyState);
    await flushControllerWork();

    expect(tabs.applied.at(-1)?.track).toBeNull();
    expect(tabs.playback).toMatchObject({
      track: null,
      paused: true,
    });
  });

  it("serializes mutations against acknowledged room revisions", async () => {
    const { controller, connection } = await createGuestController();
    connection.sent = [];

    await Promise.all([controller.skip(), controller.skip()]);

    const skipMessages = connection.sent.filter(
      (message): message is Extract<ClientMessage, { type: "playback.skip" }> =>
        message.type === "playback.skip",
    );
    expect(skipMessages.map((message) => message.expectedRevision)).toEqual([2, 3]);
  });

  it("applies changed canonical playback to an in-sync guest", async () => {
    const { connection, tabs } = await createGuestController();
    tabs.applied = [];
    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "next-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };

    connection.emitSnapshot(nextState);
    await Promise.resolve();
    await Promise.resolve();

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("next-track");
  });

  it("keeps an auto-advanced guest in sync while the correct next song buffers", async () => {
    const { controller, connection, tabs } = await createGuestController();
    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "next-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };

    connection.emitSnapshot(nextState);
    await flushControllerWork();
    expect(tabs.playback.track?.videoId).toBe("next-track");
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.pause",
      playback: {
        track: { videoId: "next-track" },
        paused: true,
        positionSeconds: 0,
        buffering: true,
      },
    });

    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(
      connection.sent.filter(
        (message) =>
          message.type === "participant.status" &&
          message.syncStatus === "out_of_sync",
      ),
    ).toHaveLength(0);
  });

  it("reports readiness only after the prepared canonical track applies", async () => {
    const { connection, tabs } = await createGuestController();
    connection.sent = [];
    tabs.applied = [];
    const prepared = roomState();
    prepared.revision = 3;
    prepared.playback = {
      track: { videoId: "next-track" },
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
      playbackId: "playback-next",
    };
    prepared.playbackPreparation = {
      playbackId: "playback-next",
      deadlineAtMs: Date.now() + 8_000,
      eligibleParticipantIds: ["host", "guest"],
      readyParticipantIds: [],
    };

    connection.emitSnapshot(prepared);
    await flushControllerWork();

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("next-track");
    expect(connection.sent).toContainEqual({
      type: "playback.ready",
      playbackId: "playback-next",
    });
  });

  it("does not publish a host buffering pause to the room", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.pause",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 12,
        buffering: true,
      },
    });

    expect(
      connection.sent.filter(
        (message) => message.type === "playback.host_state",
      ),
    ).toHaveLength(0);
  });

  it("automatically rejoins an auto-advanced guest when the correct song starts late", async () => {
    const { controller, connection, tabs } = await createGuestController();
    const nextState = roomState();
    nextState.revision = 3;
    nextState.playback = {
      track: { videoId: "next-track" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now() - 5_000,
    };

    connection.emitSnapshot(nextState);
    await flushControllerWork();
    tabs.applied = [];
    connection.sent = [];
    tabs.playback = {
      track: { videoId: "next-track" },
      paused: false,
      positionSeconds: 0,
      buffering: false,
    };

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("next-track");
    expect(
      currentPlaybackPositionSeconds(
        tabs.applied.at(-1) as PartyPlaybackState,
        Date.now(),
      ),
    ).toBeGreaterThan(4);
    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(
      connection.sent.filter(
        (message) =>
          message.type === "participant.status" &&
          message.syncStatus === "out_of_sync",
      ),
    ).toHaveLength(0);
  });

  it("ignores playback events from tabs other than the bound party tab", async () => {
    const connection = new FakeConnection();
    const tabs = new FakeTabs();
    tabs.activePartyTabId = 7;
    const controller = new PartyController(
      {
        async createRoom() {
          return {
            roomId: "room",
            inviteCode: "ABC123",
            inviteUrl: "https://party.example/join/ABC123",
            participantId: "host",
            participantToken: "token",
          };
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          throw new Error("Not used");
        },
      },
      new FakeStorage(null),
      tabs,
      () => connection,
      () => undefined,
    );

    await controller.createParty("Host");
    connection.emitSnapshot(roomState());
    await flushControllerWork();
    connection.sent = [];

    const pauseEvent = {
      type: "local.pause" as const,
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 5,
        buffering: false,
      },
    };

    await controller.handleLocalPlaybackEvent(pauseEvent, 99);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_state"),
    ).toHaveLength(0);

    await controller.handleLocalPlaybackEvent(pauseEvent, 7);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_state"),
    ).toHaveLength(1);
  });

  it("auto-advances when a near-end track change is misclassified", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: {
        track: { videoId: "current-track" },
        paused: false,
        positionSeconds: 178,
        durationSeconds: 180,
        buffering: false,
      },
    });
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.track_changed",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_requeue"),
    ).toHaveLength(0);
  });

  it("applies queue additions while awaiting resume", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection, tabs } = await createHostController();
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.progress",
        playback: {
          track: { videoId: "current-track" },
          paused: false,
          positionSeconds: 40,
          durationSeconds: 180,
          buffering: false,
        },
      });
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: {
          track: { videoId: "clicked-song" },
          paused: false,
          positionSeconds: 0,
          buffering: false,
        },
      });

      await vi.advanceTimersByTimeAsync(1_500);
      await flushControllerWork();

      const requeued = roomState();
      requeued.revision = 3;
      requeued.queue = [
        {
          id: "requeued",
          track: { videoId: "current-track" },
          addedByParticipantId: "host",
          addedAtMs: Date.now(),
        },
      ];
      requeued.playback = {
        track: null,
        paused: true,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
      };
      connection.emitSnapshot(requeued);
      await flushControllerWork();
      expect(controller.getView().localSyncStatus).toBe("ready_to_resume");

      const added = roomState();
      added.revision = 4;
      added.queue = [];
      added.playback = {
        track: { videoId: "queued-new" },
        paused: false,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
      };
      tabs.applied = [];
      connection.emitSnapshot(added);
      await flushControllerWork();

      expect(tabs.applied.at(-1)?.track?.videoId).toBe("queued-new");
      expect(controller.getView().localSyncStatus).toBe("in_sync");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requeues the party track after a deferred mid-song manual change", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection } = await createHostController();
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.progress",
        playback: {
          track: { videoId: "current-track" },
          paused: false,
          positionSeconds: 40,
          durationSeconds: 180,
          buffering: false,
        },
      });
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: {
          track: { videoId: "clicked-song" },
          paused: false,
          positionSeconds: 0,
          buffering: false,
        },
      });

      expect(connection.sent).toEqual([]);

      await vi.advanceTimersByTimeAsync(1_500);
      await flushControllerWork();

      expect(
        connection.sent.filter((message) => message.type === "playback.host_requeue"),
      ).toHaveLength(1);
      expect(controller.getView().localSyncStatus).toBe("ready_to_resume");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a deferred requeue when the track ends naturally", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection } = await createHostController();
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.progress",
        playback: {
          track: { videoId: "current-track" },
          paused: false,
          positionSeconds: 40,
          durationSeconds: 180,
          buffering: false,
        },
      });
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: {
          track: { videoId: "youtube-auto-next" },
          paused: false,
          positionSeconds: 0,
          buffering: false,
        },
      });
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.ended",
        playback: {
          track: { videoId: "current-track" },
          paused: true,
          positionSeconds: 180,
          durationSeconds: 180,
          buffering: false,
        },
      });

      await vi.advanceTimersByTimeAsync(1_500);
      await flushControllerWork();

      expect(
        connection.sent.filter((message) => message.type === "playback.host_requeue"),
      ).toHaveLength(0);
      expect(
        connection.sent.filter((message) => message.type === "playback.skip"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not requeue or push host state for a divergent play before track end", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    // YouTube Music fires play for its own auto-next song as the current track
    // ends, before the adapter emits local.ended/track_changed. This must not
    // overwrite the party song nor trigger a requeue.
    await controller.handleLocalPlaybackEvent({
      type: "local.play",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(connection.sent).toEqual([]);
    expect(controller.getView().localSyncStatus).toBe("in_sync");
  });

  it("auto-advances when native-next play arrives before track_changed", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: {
        track: { videoId: "current-track" },
        paused: false,
        positionSeconds: 178,
        durationSeconds: 180,
        buffering: false,
      },
    });
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.play",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });
    await controller.handleLocalPlaybackEvent({
      type: "local.track_changed",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_requeue"),
    ).toHaveLength(0);
  });

  it("auto-advances when YouTube Music transitions early near the end", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection } = await createHostController();
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.progress",
        playback: {
          track: { videoId: "current-track" },
          paused: false,
          positionSeconds: 168,
          durationSeconds: 180,
          buffering: false,
        },
      });
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: {
          track: { videoId: "youtube-auto-next" },
          paused: false,
          positionSeconds: 0,
          buffering: false,
        },
      });

      await vi.advanceTimersByTimeAsync(1_500);
      await flushControllerWork();

      expect(
        connection.sent.filter((message) => message.type === "playback.skip"),
      ).toHaveLength(1);
      expect(
        connection.sent.filter((message) => message.type === "playback.host_requeue"),
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-advances after a fast seek directly to the end", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.seek",
      playback: {
        track: { videoId: "current-track" },
        paused: false,
        positionSeconds: 179.5,
        durationSeconds: 180,
        buffering: false,
      },
    });
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.play",
      playback: {
        track: { videoId: "youtube-auto-next" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_requeue"),
    ).toHaveLength(0);
  });

  it("does not skip the party queue after the host seeks back and chooses another song", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection } = await createHostController();
      const playback = {
        track: { videoId: "current-track" },
        paused: false,
        positionSeconds: 178,
        durationSeconds: 180,
        buffering: false,
      };
      await controller.handleLocalPlaybackEvent({ type: "local.progress", playback });
      await controller.handleLocalPlaybackEvent({
        type: "local.seek",
        playback: { ...playback, positionSeconds: 10 },
      });
      connection.sent = [];
      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: { ...playback, track: { videoId: "manually-selected" }, positionSeconds: 0 },
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(connection.sent.filter((message) => message.type === "playback.skip")).toHaveLength(0);
      expect(connection.sent.filter((message) => message.type === "playback.host_requeue")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the canonical host song instead of skipping on stale wrong-track progress", async () => {
    const { controller, connection, tabs } = await createHostController();
    connection.sent = [];
    tabs.applied = [];
    tabs.playback = {
      track: { videoId: "youtube-auto-next" },
      paused: false,
      positionSeconds: 2,
      buffering: false,
    };

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(0);
    expect(tabs.applied.at(-1)?.track?.videoId).toBe("current-track");
    expect(controller.getView().localSyncStatus).toBe("in_sync");
  });

  it("does not consume a lone song added after the queue was empty", async () => {
    const { controller, connection, tabs } = await createHostController();
    const empty = roomState();
    empty.revision = 3;
    empty.playback = {
      track: null,
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    connection.emitSnapshot(empty);
    await flushControllerWork();

    const addedAlone = roomState();
    addedAlone.revision = 4;
    addedAlone.queue = [];
    addedAlone.playback = {
      track: { videoId: "added-alone" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    connection.emitSnapshot(addedAlone);
    await flushControllerWork();

    connection.sent = [];
    tabs.applied = [];
    tabs.playback = {
      track: { videoId: "stale-native-track" },
      paused: false,
      positionSeconds: 3,
      buffering: false,
    };
    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(0);
    expect(tabs.applied.at(-1)?.track?.videoId).toBe("added-alone");
    expect(controller.getView().state?.playback.track?.videoId).toBe(
      "added-alone",
    );
  });

  it("automatically restores a wrong-track guest without sending out-of-sync status", async () => {
    const { controller, connection, tabs } = await createGuestController();
    connection.sent = [];
    tabs.applied = [];
    tabs.playback = {
      track: { videoId: "stale-transition-track" },
      paused: false,
      positionSeconds: 2,
      buffering: false,
    };

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("current-track");
    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(connection.sent).not.toContainEqual(
      expect.objectContaining({
        type: "participant.status",
        syncStatus: "out_of_sync",
      }),
    );
  });

  it("automatically recovers a session persisted as out of sync", async () => {
    const { controller, connection, tabs } =
      await createGuestController("out_of_sync");
    await flushControllerWork();

    expect(tabs.applied.at(-1)?.track?.videoId).toBe("current-track");
    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(connection.sent).toContainEqual({
      type: "participant.status",
      syncStatus: "in_sync",
    });
  });

  it("auto-advances the queue when the current track ends", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);
    expect(
      connection.sent.filter((message) => message.type === "playback.host_requeue"),
    ).toHaveLength(0);
  });

  it("keeps host playback local-only while awaiting resume", async () => {
    const { controller, connection } = await createHostController();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.track_changed",
      playback: {
        track: { videoId: "clicked-song" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: {
        track: { videoId: "clicked-song" },
        paused: false,
        positionSeconds: 5,
        buffering: false,
      },
    });
    await controller.handleLocalPlaybackEvent({
      type: "local.play",
      playback: {
        track: { videoId: "clicked-song" },
        paused: false,
        positionSeconds: 6,
        buffering: false,
      },
    });

    expect(connection.sent).toEqual([]);
  });

  it("confirms Resume playback and advances its next natural end", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection, tabs } = await createHostController();
      await controller.handleLocalPlaybackEvent({
        type: "local.progress",
        playback: {
          track: {
            videoId: "current-track",
            title: "Correct Song",
            artist: "Correct Artist",
          },
          paused: false,
          positionSeconds: 20,
          buffering: false,
        },
      });
      const requeued = roomState();
      requeued.revision = 3;
      requeued.queue = [
        {
          id: "requeued",
          track: {
            videoId: "current-track",
            title: "Correct Song",
            artist: "Correct Artist",
          },
          addedByParticipantId: "host",
          addedAtMs: Date.now(),
        },
        {
          id: "next",
          track: { videoId: "queued-next" },
          addedByParticipantId: "host",
          addedAtMs: Date.now(),
        },
      ];
      requeued.playback = {
        track: null,
        paused: true,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
      };
      connection.snapshotOnHostRequeue = requeued;
      connection.sent = [];
      tabs.playback = {
        track: { videoId: "clicked-song" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      };

      await controller.handleLocalPlaybackEvent({
        type: "local.track_changed",
        playback: tabs.playback,
      });
      await vi.advanceTimersByTimeAsync(1_500);
      await flushControllerWork();

      expect(controller.getView().localSyncStatus).toBe("ready_to_resume");
      expect(tabs.playback.track?.videoId).toBe("clicked-song");
      expect(connection.sent).toContainEqual(
        expect.objectContaining({
          type: "playback.host_requeue",
          track: {
            videoId: "current-track",
            title: "Correct Song",
            artist: "Correct Artist",
          },
        }),
      );

      const resumed = roomState();
      resumed.revision = 4;
      resumed.queue = [requeued.queue[1]!];
      resumed.playback = {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
        playbackId: "resumed-playback",
      };
      resumed.playbackPreparation = {
        playbackId: "resumed-playback",
        deadlineAtMs: Date.now() + 8_000,
        eligibleParticipantIds: ["host"],
        readyParticipantIds: [],
      };
      connection.snapshotOnSkip = resumed;
      connection.sent = [];
      tabs.failAfterApply = true;

      await controller.resumePlayback();
      await flushControllerWork();

      expect(controller.getView().localSyncStatus).toBe("in_sync");
      expect(tabs.playback.track?.videoId).toBe("current-track");
      expect(connection.sent).toContainEqual({
        type: "playback.ready",
        playbackId: "resumed-playback",
      });
      expect(
        connection.sent.filter(
          (message) =>
            message.type === "participant.status" &&
            message.syncStatus === "in_sync",
        ),
      ).toHaveLength(1);

      const afterEnd = roomState();
      afterEnd.revision = 5;
      afterEnd.queue = [];
      afterEnd.playback = {
        track: { videoId: "queued-next" },
        paused: false,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
      };
      connection.snapshotOnSkip = afterEnd;
      connection.sent = [];

      await controller.handleLocalPlaybackEvent({
        type: "local.ended",
        playback: {
          track: { videoId: "current-track" },
          paused: true,
          positionSeconds: 180,
          durationSeconds: 180,
          buffering: false,
        },
      });
      await flushControllerWork();

      expect(
        connection.sent.filter((message) => message.type === "playback.skip"),
      ).toHaveLength(1);
      expect(tabs.playback.track?.videoId).toBe("queued-next");
      expect(controller.getView().localSyncStatus).toBe("in_sync");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores late snapshots and expiration events from a replaced party", async () => {
    const oldConnection = new FakeConnection();
    const newConnection = new FakeConnection();
    const tabs = new FakeTabs();
    const storage = new FakeStorage({
      roomId: "old-room",
      participantId: "old-host",
      participantToken: "old-token",
      displayName: "Old Host",
      localSyncStatus: "in_sync",
    });
    const controller = new PartyController(
      {
        async createRoom() {
          return {
            roomId: "new-room",
            inviteCode: "NEW123",
            inviteUrl: "https://party.example/join/NEW123",
            participantId: "new-host",
            participantToken: "new-token",
          };
        },
        async joinRoom() {
          throw new Error("Not used");
        },
        async leaveRoom() {
          throw new Error("Not used");
        },
      },
      storage,
      tabs,
      (credentials) =>
        credentials.roomId === "old-room" ? oldConnection : newConnection,
      () => undefined,
    );

    await controller.initialize();
    const oldState = roomState();
    oldState.roomId = "old-room";
    oldState.hostParticipantId = "old-host";
    oldConnection.emitSnapshot(oldState);
    await flushControllerWork();

    await controller.createParty("New Host");
    const newState = roomState();
    newState.roomId = "new-room";
    newState.hostParticipantId = "new-host";
    newState.playback.track = { videoId: "new-party-track" };
    newConnection.emitSnapshot(newState);
    await flushControllerWork();

    const staleState = roomState();
    staleState.roomId = "old-room";
    staleState.hostParticipantId = "old-host";
    staleState.playback.track = { videoId: "stale-old-track" };
    oldConnection.emitSnapshot(staleState);
    oldConnection.emitConnectionState("expired");
    await flushControllerWork();

    expect(controller.getView().roomId).toBe("new-room");
    expect(controller.getView().state?.roomId).toBe("new-room");
    expect(storage.saved?.roomId).toBe("new-room");
    expect(tabs.applied.at(-1)?.track?.videoId).not.toBe("stale-old-track");
  });

  it("accepts a host-selected song when the new party has no current track", async () => {
    const { controller, connection } = await createHostController();
    const empty = roomState();
    empty.revision = 3;
    empty.playback = {
      track: null,
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    connection.emitSnapshot(empty);
    await flushControllerWork();
    connection.sent = [];

    await controller.handleLocalPlaybackEvent({
      type: "local.track_changed",
      playback: {
        track: { videoId: "host-selected" },
        paused: false,
        positionSeconds: 0,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.host_state"),
    ).toHaveLength(1);
    expect(connection.sent).toContainEqual(
      expect.objectContaining({
        type: "playback.host_state",
        playback: expect.objectContaining({
          track: { videoId: "host-selected" },
        }),
      }),
    );
  });

  it("suppresses duplicate native events until the queued track finishes applying", async () => {
    const { controller, connection, tabs } = await createHostController();
    const advanced = roomState();
    advanced.revision = 3;
    advanced.playback = {
      track: { videoId: "queued-next" },
      paused: false,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    connection.snapshotOnSkip = advanced;
    connection.sent = [];
    tabs.applicationResult = "navigating";

    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "current-track" },
        paused: true,
        positionSeconds: 180,
        durationSeconds: 180,
        buffering: false,
      },
    });
    await flushControllerWork();

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: {
        track: { videoId: "youtube-native-next" },
        paused: false,
        positionSeconds: 2,
        buffering: false,
      },
    });
    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: {
        track: { videoId: "youtube-native-next" },
        paused: true,
        positionSeconds: 3,
        durationSeconds: 3,
        buffering: false,
      },
    });

    expect(
      connection.sent.filter((message) => message.type === "playback.skip"),
    ).toHaveLength(1);

    tabs.applicationResult = "applied";
    await controller.handleContentReady();
    await controller.handleLocalPlaybackEvent({
      type: "local.pause",
      playback: {
        track: { videoId: "queued-next" },
        paused: true,
        positionSeconds: 4,
        buffering: false,
      },
    });

    expect(controller.getView().localSyncStatus).toBe("in_sync");
    expect(
      connection.sent.filter((message) => message.type === "playback.host_state"),
    ).toHaveLength(1);
  });

  it("clears an expired room instead of reconnecting forever", async () => {
    const { controller, connection } = await createGuestController();

    connection.emitConnectionState("expired");
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.getView()).toMatchObject({
      roomId: null,
      localSyncStatus: "not_joined",
      lastError: "This party has expired. Create or join another party.",
    });
  });

  it("surfaces prolonged reconnect failures without discarding a retryable session", async () => {
    const { controller, connection } = await createGuestController();

    connection.emitConnectionState("reconnecting");
    connection.emitConnectionState("failed");
    await flushControllerWork();

    expect(controller.getView()).toMatchObject({
      roomId: "room",
      localSyncStatus: "connection_failed",
      lastError: expect.stringContaining("Automatic retries will continue"),
    });

    connection.emitConnectionState("connected");
    await flushControllerWork();

    expect(controller.getView()).toMatchObject({
      roomId: "room",
      localSyncStatus: "in_sync",
      lastError: undefined,
    });
  });

  it("reconciles a preparation release that arrives while hostResumeInFlight is still settling", async () => {
    const { controller, connection, tabs } = await createHostController();
    const initial = roomState();
    initial.playback = {
      track: null,
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: Date.now(),
    };
    initial.queue = [
      {
        id: "q1",
        track: { videoId: "resumed-track", title: "Resumed" },
        addedByParticipantId: "host",
        addedAtMs: Date.now(),
      },
    ];
    connection.emitSnapshot(initial);
    await flushControllerWork();

    // Put host in ready_to_resume state.
    const preparedSnapshot: PartyRoomState = {
      ...initial,
      revision: 3,
      queue: [],
      playback: {
        track: { videoId: "resumed-track", title: "Resumed" },
        paused: true,
        positionSeconds: 0,
        effectiveAtMs: Date.now(),
        playbackId: "prep-resume",
      },
      playbackPreparation: {
        playbackId: "prep-resume",
        deadlineAtMs: Date.now() + 8_000,
        eligibleParticipantIds: ["host"],
        readyParticipantIds: [],
      },
    };
    const releasedSnapshot: PartyRoomState = {
      ...preparedSnapshot,
      revision: 4,
      playback: {
        ...preparedSnapshot.playback,
        paused: false,
        effectiveAtMs: Date.now() + 1_000,
      },
      playbackPreparation: undefined,
    };

    // Simulate the server releasing playback the moment playback.ready is sent
    // (while resumePlayback is still awaiting setLocalSyncStatus/storage.save).
    const originalSend = connection.send.bind(connection);
    connection.send = (message) => {
      originalSend(message);
      if (message.type === "playback.ready" && message.playbackId === "prep-resume") {
        connection.emitSnapshot(releasedSnapshot);
      }
    };
    connection.snapshotOnSkip = preparedSnapshot;

    await controller.resumePlayback();

    expect(tabs.playback.track?.videoId).toBe("resumed-track");
    expect(tabs.playback.paused).toBe(false);
    expect(controller.getView().localSyncStatus).toBe("in_sync");
  });

  it("does not hijack an unjoined guest's tab or skip the room after automatic host promotion", async () => {
    const { controller, connection, tabs } = await createGuestController("ready_to_join");
    tabs.playback = {
      track: { videoId: "private-song" },
      paused: false,
      positionSeconds: 45,
      durationSeconds: 180,
      buffering: false,
    };
    const promoted = roomState();
    promoted.revision = 3;
    promoted.hostParticipantId = "guest";
    promoted.participants = promoted.participants.map((p) => ({
      ...p,
      role: p.participantId === "guest" ? "host" : "guest",
    }));
    connection.emitSnapshot(promoted);
    await flushControllerWork();

    await controller.handleLocalPlaybackEvent({
      type: "local.progress",
      playback: tabs.playback,
    });
    await controller.handleLocalPlaybackEvent({
      type: "local.ended",
      playback: tabs.playback,
    });

    expect(tabs.applied).toEqual([]);
    expect(connection.sent.filter((m) => m.type === "playback.skip")).toEqual([]);
    expect(controller.getView().localSyncStatus).toBe("ready_to_join");
  });

  it("transitions honestly to out_of_sync after repeated verification failures instead of lying as in_sync", async () => {
    const { controller, connection, tabs } = await createGuestController();
    tabs.positionOffsetSeconds = 3;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = roomState();
      next.revision = 3 + attempt;
      next.playback = {
        ...next.playback,
        positionSeconds: 20 + attempt * 10,
      };
      connection.emitSnapshot(next);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(controller.getView().localSyncStatus).toBe("out_of_sync");
    expect(connection.sent).toContainEqual({
      type: "participant.status",
      syncStatus: "out_of_sync",
    });
  });

  it("does not poll tabs in the drift monitor while the room is paused", async () => {
    vi.useFakeTimers();
    try {
      const { controller, connection, tabs } = await createGuestController();
      const getPlaybackSpy = vi.spyOn(tabs, "getPlayback");
      const pausedState = roomState();
      pausedState.revision = 3;
      pausedState.playback = { ...pausedState.playback, paused: true };
      connection.emitSnapshot(pausedState);
      await flushControllerWork();
      getPlaybackSpy.mockClear();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(getPlaybackSpy).not.toHaveBeenCalled();
      await controller.leaveParty();
    } finally {
      vi.useRealTimers();
    }
  });
});
