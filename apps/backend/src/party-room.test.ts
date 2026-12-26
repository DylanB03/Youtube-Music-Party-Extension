import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyPlayback, defaultPermissions, type PartyRoomState } from "@ytm-party/shared";
import { PartyRoom } from "./party-room";
import { createRoomAuth, issueConnectionTicket } from "./domain/room-auth";
import type { Env, RoomAuth } from "./types";

function harness(socketReadyState: number = WebSocket.OPEN) {
  const room: PartyRoomState = {
    roomId: "room",
    inviteCode: "ABC123",
    revision: 1,
    hostParticipantId: "host",
    permissions: defaultPermissions(),
    playback: { ...emptyPlayback(1_000), track: { videoId: "song" } },
    queue: [],
    participants: ["host", "guest"].map((id) => ({
      participantId: id,
      displayName: id,
      role: id === "host" ? "host" : "guest",
      syncStatus: "in_sync",
      connected: true,
      connectedAtMs: 1_000,
      lastSeenAtMs: 1_000,
    })),
    hostDisconnectedAtMs: 1_000,
    createdAtMs: 1_000,
    lastActivityAtMs: 1_000,
    expiresAtMs: 100_000,
  };
  const auth = createRoomAuth("host", "token");
  auth.usesLegacyInviteKv = true;
  const saved = new Map<string, unknown>([
    ["roomState", room],
    ["roomAuth", auth],
  ]);
  const storage = {
    get: vi.fn(async (key: string) => saved.get(key)),
    put: vi.fn(async (entries: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(entries)) saved.set(key, value);
    }),
    deleteAll: vi.fn(async () => {
      saved.clear();
    }),
    setAlarm: vi.fn(async () => undefined),
  };
  const socket = {
    readyState: socketReadyState,
    deserializeAttachment: () => ({
      participantId: "guest",
      displayName: "Guest",
      messageWindowStartedAtMs: 1_000,
      messageCount: 0,
    }),
    serializeAttachment: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
  };
  const deleteInvite = vi.fn(async (): Promise<void> => undefined);
  const object = new PartyRoom(
    { storage, getWebSockets: () => [socket] } as unknown as DurableObjectState,
    {
      INVITES: { delete: deleteInvite },
      HOST_RECONNECT_GRACE_MS: "5000",
    } as unknown as Env,
  );
  return { object, room, saved, storage, socket, deleteInvite };
}

describe("room lifecycle orchestration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects a reconnect ticket issued just before participant retention expires", async () => {
    vi.useFakeTimers();
    const { object, room, saved } = harness(WebSocket.CLOSED);
    room.expiresAtMs = 1_000_000;
    const auth = saved.get("roomAuth") as RoomAuth;
    auth.participantTokens.guest = "synthetic-guest";
    const guest = room.participants.find(
      (participant) => participant.participantId === "guest",
    )!;
    const { ticket } = issueConnectionTicket(auth, guest, 296_000, 30_000);
    vi.setSystemTime(301_000);
    await object.alarm();
    expect(
      room.participants.some((participant) => participant.participantId === "guest"),
    ).toBe(false);
    const response = await object.fetch(
      new Request(`https://room.local/connect?ticket=${ticket}`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(response.status).toBe(401);
    expect(
      room.participants.some((participant) => participant.participantId === "guest"),
    ).toBe(false);
  });

  it("completes the WebSocket close handshake cleanly and marks guest disconnected without bumping revision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, room, storage, socket } = harness(WebSocket.CLOSING);
    socket.close.mockImplementation(() => {
      socket.readyState = WebSocket.CLOSED;
    });

    const closing = object.webSocketClose(socket as unknown as WebSocket);

    expect(socket.close).toHaveBeenCalledWith(1000, "Connection closed");
    await closing;
    const guest = room.participants.find(
      (participant) => participant.participantId === "guest",
    );
    expect(guest?.lastSeenAtMs).toBe(2_000);
    expect(guest?.connected).toBe(false);
    // Guest disconnect must NOT bump room.revision and cause stale_revision on host mutations.
    expect(room.revision).toBe(1);
    expect(storage.setAlarm).toHaveBeenCalled();
  });

  it("still cleans up participant state if socket.close throws inside webSocketClose", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, room, socket } = harness(WebSocket.CLOSED);
    socket.close.mockImplementation(() => {
      throw new Error("Socket already closed");
    });
    await object.webSocketClose(socket as unknown as WebSocket);
    expect(
      room.participants.find((participant) => participant.participantId === "guest")
        ?.connected,
    ).toBe(false);
  });

  it("does not burn a storage.setAlarm write on read-only clock pings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, storage, socket } = harness();
    await object.webSocketMessage(
      socket as unknown as WebSocket,
      JSON.stringify({ type: "clock.ping", clientSentAtMs: 2_000 }),
    );
    expect(socket.send).toHaveBeenCalledWith(
      JSON.stringify({
        type: "clock.pong",
        clientSentAtMs: 2_000,
        serverSentAtMs: 2_000,
      }),
    );
    expect(storage.setAlarm).not.toHaveBeenCalled();
  });

  it("expires the room immediately when the last participant leaves via WebSocket", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, room, saved, socket } = harness();
    room.participants = [room.participants[1]!];
    room.hostParticipantId = "guest";

    await object.webSocketMessage(
      socket as unknown as WebSocket,
      JSON.stringify({
        type: "participant.leave",
        operationId: "last-leave",
        expectedRevision: 1,
      }),
    );

    expect(saved.size).toBe(0);
    expect(socket.close).toHaveBeenCalledWith(1000, "Participant left");
  });

  it("prunes disconnected guest from playbackPreparation and releases track immediately", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, room, socket } = harness(WebSocket.CLOSING);
    room.playback = {
      track: { videoId: "next" },
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: 1_500,
      playbackId: "prep-1",
    };
    room.playbackPreparation = {
      playbackId: "prep-1",
      deadlineAtMs: 9_500,
      eligibleParticipantIds: ["host", "guest"],
      readyParticipantIds: ["host"],
    };
    socket.close.mockImplementation(() => {
      socket.readyState = WebSocket.CLOSED;
    });

    await object.webSocketClose(socket as unknown as WebSocket);

    expect(room.playbackPreparation).toBeUndefined();
    expect(room.playback.paused).toBe(false);
    expect(room.playback.effectiveAtMs).toBe(3_000);
    expect(room.revision).toBe(2);
  });

  it("does not transfer host early when playback preparation wakes the room", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    const { object, room, storage } = harness();
    room.playback.playbackId = "prepared";
    room.playbackPreparation = {
      playbackId: "prepared",
      deadlineAtMs: 2_000,
      eligibleParticipantIds: ["host"],
      readyParticipantIds: [],
    };
    await object.alarm();
    expect(room.hostParticipantId).toBe("host");
    expect(storage.setAlarm).toHaveBeenLastCalledWith(6_000);
    vi.setSystemTime(6_000);
    await object.alarm();
    expect(room.hostParticipantId).toBe("guest");
  });

  it("rejects a concurrent join while expiration awaits invite cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_001);
    const { object, saved, deleteInvite } = harness();
    let finishDelete!: () => void;
    deleteInvite.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    );
    const expiration = object.alarm();
    await vi.waitFor(() => expect(deleteInvite).toHaveBeenCalled());
    const response = await object.fetch(
      new Request("https://room.local/join", {
        method: "POST",
        body: JSON.stringify({
          inviteCode: "ABC123",
          displayName: "New Guest",
          nowMs: 100_001,
        }),
      }),
    );
    expect(response.status).toBe(410);
    finishDelete();
    await expiration;
    expect(saved.size).toBe(0);
  });
});
