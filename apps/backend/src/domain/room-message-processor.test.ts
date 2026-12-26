import { describe, expect, it } from "vitest";
import type { ClientMessage, PartyRoomState, ServerMessage } from "@ytm-party/shared";
import { processRoomMessage } from "./room-message-processor";
import type { RoomLimits } from "./room-limits";
import type { RoomAuth, SessionMeta } from "../types";

function createRoom(): PartyRoomState {
  return {
    roomId: "room-a",
    revision: 7,
    hostParticipantId: "host",
    inviteCode: "ABC123",
    permissions: {
      guestsCanSkip: false,
      guestsCanAddToQueue: true,
      guestsCanRemoveFromQueue: false,
    },
    playback: {
      track: { videoId: "playing" },
      paused: false,
      positionSeconds: 5,
      effectiveAtMs: 1_000,
    },
    queue: [],
    participants: [
      {
        participantId: "host",
        displayName: "Host",
        role: "host",
        syncStatus: "in_sync",
        connectedAtMs: 100,
        lastSeenAtMs: 100,
      },
      {
        participantId: "guest",
        displayName: "Guest",
        role: "guest",
        syncStatus: "in_sync",
        connectedAtMs: 200,
        lastSeenAtMs: 200,
      },
    ],
  };
}

function createAuth(): RoomAuth {
  return {
    participantTokens: { host: "host-token", guest: "guest-token" },
    connectionTickets: {},
    operationResults: {},
  };
}

const limits: RoomLimits = {
  maxParticipants: 50,
  maxQueueItems: 200,
  maxMessageBytes: 16_384,
  maxMessagesPerWindow: 120,
  messageWindowMs: 10_000,
  maxDisplayNameLength: 40,
};

function session(participantId: string): SessionMeta {
  return {
    participantId,
    displayName: participantId,
    messageWindowStartedAtMs: 0,
    messageCount: 0,
  };
}

async function dispatch(
  room: PartyRoomState,
  auth: RoomAuth,
  participantId: string,
  message: ClientMessage,
  connectedIds: Set<string> = new Set(["host", "guest"]),
): Promise<{
  sent: ServerMessage[];
  broadcasts: number;
  closedParticipants: string[];
  persists: number;
}> {
  const sent: ServerMessage[] = [];
  const closedParticipants: string[] = [];
  let broadcasts = 0;
  let persists = 0;
  const socket = { close() {} } as unknown as WebSocket;
  await processRoomMessage({
    socket,
    raw: JSON.stringify(message),
    session: session(participantId),
    room,
    auth,
    limits,
    send: (outgoing) => sent.push(outgoing),
    persist: async () => {
      persists += 1;
    },
    broadcast: () => {
      broadcasts += 1;
    },
    connectedParticipantIds: () => connectedIds,
    closeParticipant: (closedParticipantId) => {
      closedParticipants.push(closedParticipantId);
    },
    now: () => 5_000,
  });
  return { sent, broadcasts, closedParticipants, persists };
}

describe("room message processor", () => {
  it("broadcasts presence updates without bumping the room revision", async () => {
    const room = createRoom();
    const auth = createAuth();

    const { broadcasts, persists } = await dispatch(room, auth, "guest", {
      type: "participant.status",
      syncStatus: "out_of_sync",
    });

    expect(room.revision).toBe(7);
    expect(broadcasts).toBe(1);
    expect(persists).toBe(1);
    expect(
      room.participants.find((participant) => participant.participantId === "guest")
        ?.syncStatus,
    ).toBe("out_of_sync");
  });

  it("does not let a stale presence update reject a concurrent authoritative mutation", async () => {
    const room = createRoom();
    const auth = createAuth();

    await dispatch(room, auth, "guest", {
      type: "participant.status",
      syncStatus: "navigating",
    });

    // The host action still expects the revision it last observed (7).
    const { sent } = await dispatch(room, auth, "host", {
      type: "queue.add",
      operationId: "op-1",
      track: { videoId: "queued" },
      expectedRevision: 7,
    });

    const result = sent.find((message) => message.type === "operation.result");
    expect(result).toMatchObject({ type: "operation.result", accepted: true });
    expect(room.revision).toBe(8);
  });

  it("bumps the revision for accepted queue mutations", async () => {
    const room = createRoom();
    const auth = createAuth();

    await dispatch(room, auth, "host", {
      type: "queue.add",
      operationId: "op-2",
      track: { videoId: "queued" },
      expectedRevision: 7,
    });

    expect(room.revision).toBe(8);
    expect(room.queue).toHaveLength(1);
  });

  it("starts a prepared track only after all eligible listeners report ready", async () => {
    const room = createRoom();
    const auth = createAuth();
    room.playback = {
      track: { videoId: "next" },
      paused: true,
      positionSeconds: 0,
      effectiveAtMs: 4_000,
      playbackId: "playback-next",
    };
    room.playbackPreparation = {
      playbackId: "playback-next",
      deadlineAtMs: 12_000,
      eligibleParticipantIds: ["host", "guest"],
      readyParticipantIds: [],
    };

    const hostResult = await dispatch(room, auth, "host", {
      type: "playback.ready",
      playbackId: "playback-next",
    });
    expect(room.revision).toBe(7);
    expect(room.playback.paused).toBe(true);
    expect(hostResult.broadcasts).toBe(1);

    const guestResult = await dispatch(room, auth, "guest", {
      type: "playback.ready",
      playbackId: "playback-next",
    });
    expect(room.revision).toBe(8);
    expect(room.playback.paused).toBe(false);
    expect(room.playback.effectiveAtMs).toBe(6_000);
    expect(room.playbackPreparation).toBeUndefined();
    expect(guestResult.broadcasts).toBe(1);
  });

  it("removes a leaving host, transfers host, and closes the leaving participant", async () => {
    const room = createRoom();
    const auth = createAuth();

    const { sent, broadcasts, closedParticipants, persists } = await dispatch(
      room,
      auth,
      "host",
      {
        type: "participant.leave",
        operationId: "host-leave",
        expectedRevision: 7,
      },
      new Set(["host", "guest"]),
    );

    expect(room.revision).toBe(8);
    expect(room.hostParticipantId).toBe("guest");
    expect(room.participants.map((participant) => participant.participantId)).toEqual([
      "guest",
    ]);
    expect(room.participants[0]?.role).toBe("host");
    expect(auth.participantTokens.host).toBeUndefined();
    expect(auth.participantTokens.guest).toBe("guest-token");
    expect(broadcasts).toBe(1);
    expect(persists).toBe(1);
    expect(sent).toContainEqual({
      type: "operation.result",
      operationId: "host-leave",
      accepted: true,
      revision: 8,
    });
    expect(closedParticipants).toEqual(["host"]);
  });

  it("scopes cached operation results per participant so guests cannot collide with host operationIds", async () => {
    const room = createRoom();
    const auth = createAuth();

    const guestResult = await dispatch(room, auth, "guest", {
      type: "queue.add",
      operationId: "shared-op-id",
      track: { videoId: "guest-song" },
      expectedRevision: 7,
    });
    expect(guestResult.sent).toContainEqual({
      type: "operation.result",
      operationId: "shared-op-id",
      accepted: true,
      revision: 8,
    });

    const hostResult = await dispatch(room, auth, "host", {
      type: "queue.add",
      operationId: "shared-op-id",
      track: { videoId: "host-song" },
      expectedRevision: 8,
    });
    expect(hostResult.sent).toContainEqual({
      type: "operation.result",
      operationId: "shared-op-id",
      accepted: true,
      revision: 9,
    });
    expect(room.queue.map((item) => item.track.videoId)).toEqual([
      "guest-song",
      "host-song",
    ]);
  });

  it("skips storage writes for no-op status updates and transient stale_revision rejections", async () => {
    const room = createRoom();
    const auth = createAuth();

    const redundantStatus = await dispatch(room, auth, "guest", {
      type: "participant.status",
      syncStatus: "in_sync",
    });
    expect(redundantStatus.persists).toBe(0);
    expect(redundantStatus.broadcasts).toBe(0);

    const stale = await dispatch(room, auth, "host", {
      type: "queue.add",
      operationId: "stale-op",
      track: { videoId: "x" },
      expectedRevision: 1,
    });
    expect(stale.persists).toBe(0);
    expect(stale.sent.some((m) => m.type === "room.snapshot")).toBe(true);
  });

  it("supports host kick and expires empty room on last participant.leave", async () => {
    const room = createRoom();
    const auth = createAuth();

    const kicked = await dispatch(room, auth, "host", {
      type: "participant.kick",
      operationId: "kick-1",
      targetParticipantId: "guest",
      expectedRevision: 7,
    });
    expect(kicked.closedParticipants).toEqual(["guest"]);
    expect(auth.participantTokens.guest).toBeUndefined();
    expect(room.participants.map((p) => p.participantId)).toEqual(["host"]);

    let emptied = false;
    const socket = { close() {} } as unknown as WebSocket;
    await processRoomMessage({
      socket,
      raw: JSON.stringify({
        type: "participant.leave",
        operationId: "final-leave",
        expectedRevision: 8,
      }),
      session: session("host"),
      room,
      auth,
      limits,
      send: () => undefined,
      persist: async () => undefined,
      broadcast: () => undefined,
      connectedParticipantIds: () => new Set(["host"]),
      closeParticipant: () => undefined,
      onRoomEmpty: async () => {
        emptied = true;
      },
      now: () => 6_000,
    });
    expect(emptied).toBe(true);
  });
});
