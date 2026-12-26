import {
  isClientMessage,
  type ClientMessage,
  type PartyRoomState,
  type ServerMessage,
} from "@ytm-party/shared";
import { generateId } from "../lib/ids";
import type { RoomAuth, SessionMeta } from "../types";
import {
  consumeMessageAllowance,
  messageSizeBytes,
} from "./connection-guard";
import {
  getOperationResult,
  removeParticipantAuth,
  rememberOperationResult,
} from "./room-auth";
import type { RoomLimits } from "./room-limits";
import { applyRoomMutation, markPlaybackReady } from "./room-state";

export type RoomMessageOutcome = {
  mutated: boolean;
  shouldScheduleAlarm: boolean;
  roomEmpty?: boolean;
};

type RoomMessageContext = {
  socket: WebSocket;
  raw: unknown;
  session: SessionMeta;
  room: PartyRoomState;
  auth: RoomAuth;
  limits: RoomLimits;
  send: (message: ServerMessage) => void;
  persist: () => Promise<void>;
  broadcast: () => void;
  connectedParticipantIds: () => Set<string>;
  closeParticipant: (participantId: string, code: number, reason: string) => void;
  onRoomEmpty?: () => Promise<void>;
  now: () => number;
};

export async function processRoomMessage({
  socket,
  raw,
  session,
  room,
  auth,
  limits,
  send,
  persist,
  broadcast,
  connectedParticipantIds,
  closeParticipant,
  onRoomEmpty,
  now,
}: RoomMessageContext): Promise<RoomMessageOutcome> {
  if (messageSizeBytes(raw) > limits.maxMessageBytes) {
    send({
      type: "room.error",
      code: "message_too_large",
      message: "Party message is too large.",
    });
    socket.close(1009, "Message too large");
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (
    !consumeMessageAllowance(
      session,
      now(),
      limits.maxMessagesPerWindow,
      limits.messageWindowMs,
    )
  ) {
    send({
      type: "room.error",
      code: "rate_limited",
      message: "Too many party messages.",
    });
    socket.close(1008, "Message rate exceeded");
    return { mutated: false, shouldScheduleAlarm: false };
  }

  const message = parseClientMessage(raw);
  if (!message) {
    send({
      type: "room.error",
      code: "invalid_message",
      message: "Message must be valid JSON with a known shape.",
    });
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (message.type === "clock.ping") {
    send({
      type: "clock.pong",
      clientSentAtMs: message.clientSentAtMs,
      serverSentAtMs: now(),
    });
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (message.type === "room.snapshot.request") {
    send({ type: "room.snapshot", state: room });
    return { mutated: false, shouldScheduleAlarm: false };
  }

  const eventTimeMs = now();
  if (message.type === "playback.ready") {
    const readiness = markPlaybackReady(
      room,
      session.participantId,
      message.playbackId,
      eventTimeMs,
    );
    if (readiness.changed) {
      room.lastActivityAtMs = eventTimeMs;
      if (readiness.started) room.revision += 1;
      await persist();
      broadcast();
      return { mutated: true, shouldScheduleAlarm: readiness.started };
    }
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (message.type === "participant.status") {
    const result = applyRoomMutation(
      room,
      message,
      session.participantId,
      eventTimeMs,
      () => generateId("queue"),
      limits,
    );
    if (result.changed) {
      room.lastActivityAtMs = eventTimeMs;
      if (result.playbackStarted) room.revision += 1;
      await persist();
      broadcast();
      return { mutated: true, shouldScheduleAlarm: Boolean(result.playbackStarted) };
    }
    return { mutated: false, shouldScheduleAlarm: false };
  }

  const cachedResult = getOperationResult(
    auth,
    session.participantId,
    message.operationId,
  );
  if (cachedResult) {
    send(cachedResult);
    return { mutated: false, shouldScheduleAlarm: false };
  }
  const result = applyRoomMutation(
    room,
    message,
    session.participantId,
    eventTimeMs,
    () => generateId("queue"),
    limits,
    connectedParticipantIds(),
    () => generateId("playback"),
  );
  if (result.error) {
    const operationResult: Extract<
      ServerMessage,
      { type: "operation.result" }
    > = {
      type: "operation.result",
      operationId: message.operationId,
      accepted: false,
      revision: room.revision,
      error: {
        code: result.error.code,
        message: result.error.message,
      },
    };
    // Avoid persisting transient stale_revision rejections to save DO writes.
    if (result.error.code !== "stale_revision") {
      rememberOperationResult(auth, session.participantId, operationResult);
      await persist();
    }
    send(operationResult);
    if (result.error.includeSnapshot) {
      send({ type: "room.snapshot", state: room });
    }
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (result.noOp) {
    send({
      type: "operation.result",
      operationId: message.operationId,
      accepted: true,
      revision: room.revision,
    });
    return { mutated: false, shouldScheduleAlarm: false };
  }
  if (!result.changed) {
    return { mutated: false, shouldScheduleAlarm: false };
  }

  room.lastActivityAtMs = eventTimeMs;
  room.revision += 1;
  const operationResult: Extract<
    ServerMessage,
    { type: "operation.result" }
  > = {
    type: "operation.result",
    operationId: message.operationId,
    accepted: true,
    revision: room.revision,
  };
  rememberOperationResult(auth, session.participantId, operationResult);
  if (message.type === "participant.leave") {
    removeParticipantAuth(auth, session.participantId);
  }
  if (result.kickedParticipantId) {
    removeParticipantAuth(auth, result.kickedParticipantId);
  }

  if (message.type === "participant.leave" && room.participants.length === 0) {
    send(operationResult);
    closeParticipant(session.participantId, 1000, "Participant left");
    if (onRoomEmpty) {
      await onRoomEmpty();
    } else {
      await persist();
    }
    return { mutated: true, shouldScheduleAlarm: false, roomEmpty: true };
  }

  await persist();
  broadcast();
  send(operationResult);
  if (message.type === "participant.leave") {
    closeParticipant(session.participantId, 1000, "Participant left");
  }
  if (result.kickedParticipantId) {
    closeParticipant(result.kickedParticipantId, 1008, "Removed by host");
  }
  return { mutated: true, shouldScheduleAlarm: true };
}

function parseClientMessage(raw: unknown): ClientMessage | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isClientMessage(parsed)) return null;
  return parsed;
}
