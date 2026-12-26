import {
  type ClientMessage,
  type ParticipantState,
  type PlaybackPreparation,
  type PartyRoomState,
  type QueueItem,
  type Track,
  normalizeRoomPermissions,
  sanitizeTrack,
} from "@ytm-party/shared";
import type { RoomLimits } from "./room-limits";

export type RoomMutationError = {
  code: string;
  message: string;
  includeSnapshot?: boolean;
};

export type RoomMutationResult = {
  changed: boolean;
  noOp?: boolean;
  playbackStarted?: boolean;
  kickedParticipantId?: string;
  error?: RoomMutationError;
};

type QueueIdFactory = () => string;

export const PLAYBACK_PREPARE_TIMEOUT_MS = 8_000;
export const PLAYBACK_START_LEAD_MS = 1_000;
const MAX_HOST_OBSERVATION_AGE_MS = 2_000;

export function applyRoomMutation(
  state: PartyRoomState,
  message: ClientMessage,
  participantId: string,
  nowMs: number,
  createQueueId: QueueIdFactory,
  limits?: Pick<RoomLimits, "maxQueueItems">,
  connectedParticipantIds: Set<string> = new Set(),
  createPlaybackId: () => string = () =>
    `playback-${state.revision + 1}-${nowMs}`,
): RoomMutationResult {
  touchParticipant(state, participantId, nowMs);

  if (
    message.type === "clock.ping" ||
    message.type === "room.snapshot.request" ||
    message.type === "playback.ready"
  ) {
    return { changed: false };
  }

  if (message.type === "participant.status") {
    const existing = state.participants.find(
      (participant) => participant.participantId === participantId,
    );
    if (!existing) return { changed: false };
    const statusChanged = existing.syncStatus !== message.syncStatus;
    if (statusChanged) {
      updateParticipant(state, participantId, { syncStatus: message.syncStatus });
    }
    let playbackStarted = false;
    let prepChanged = false;
    if (
      message.syncStatus === "track_unavailable" ||
      message.syncStatus === "out_of_sync"
    ) {
      const pruned = prunePreparationParticipant(state, participantId, nowMs);
      prepChanged = pruned.changed;
      playbackStarted = pruned.started;
    }
    return {
      changed: statusChanged || prepChanged,
      playbackStarted,
    };
  }

  const revisionError = validateRevision(state, message.expectedRevision);
  if (revisionError) {
    return { changed: false, error: revisionError };
  }

  switch (message.type) {
    case "participant.leave": {
      const remainingConnectedIds = new Set(connectedParticipantIds);
      remainingConnectedIds.delete(participantId);
      const removed = removeParticipant(
        state,
        participantId,
        remainingConnectedIds,
        nowMs,
      );
      if (!removed) return { changed: false, noOp: true };
      const pruned = prunePreparationParticipant(state, participantId, nowMs);
      return { changed: true, playbackStarted: pruned.started };
    }

    case "participant.kick": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      if (message.targetParticipantId === participantId) {
        return {
          changed: false,
          error: {
            code: "invalid_target",
            message: "Use Leave party to remove yourself from the room.",
          },
        };
      }
      const remainingConnectedIds = new Set(connectedParticipantIds);
      remainingConnectedIds.delete(message.targetParticipantId);
      const removed = removeParticipant(
        state,
        message.targetParticipantId,
        remainingConnectedIds,
        nowMs,
      );
      if (!removed) return { changed: false, noOp: true };
      const pruned = prunePreparationParticipant(
        state,
        message.targetParticipantId,
        nowMs,
      );
      return {
        changed: true,
        playbackStarted: pruned.started,
        kickedParticipantId: message.targetParticipantId,
      };
    }

    case "host.transfer": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      if (message.targetParticipantId === participantId) {
        return { changed: false, noOp: true };
      }
      const target = state.participants.find(
        (candidate) => candidate.participantId === message.targetParticipantId,
      );
      if (!target) {
        return {
          changed: false,
          error: {
            code: "not_found",
            message: "That listener is no longer in the party.",
          },
        };
      }
      if (
        connectedParticipantIds.size > 0 &&
        !connectedParticipantIds.has(target.participantId)
      ) {
        return {
          changed: false,
          error: {
            code: "participant_offline",
            message: "Host controls can only be transferred to a connected listener.",
          },
        };
      }
      state.hostParticipantId = target.participantId;
      delete state.hostDisconnectedAtMs;
      state.participants = state.participants.map((participant) => ({
        ...participant,
        role:
          participant.participantId === target.participantId ? "host" : "guest",
      }));
      return { changed: true };
    }

    case "permissions.update": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      const nextPermissions = normalizeRoomPermissions(message.permissions);
      if (
        state.permissions.guestsCanSkip === nextPermissions.guestsCanSkip &&
        state.permissions.guestsCanAddToQueue ===
          nextPermissions.guestsCanAddToQueue &&
        state.permissions.guestsCanRemoveFromQueue ===
          nextPermissions.guestsCanRemoveFromQueue
      ) {
        return { changed: false, noOp: true };
      }
      state.permissions = nextPermissions;
      return { changed: true };
    }

    case "playback.host_state": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      const observationAgeMs = Math.max(
        0,
        Math.min(
          MAX_HOST_OBSERVATION_AGE_MS,
          nowMs - message.playback.effectiveAtMs,
        ),
      );
      const sanitizedTrack = message.playback.track
        ? sanitizeTrack(message.playback.track)
        : null;
      const preservesPreparation = Boolean(
        state.playbackPreparation &&
          message.playback.paused &&
          message.playback.positionSeconds <= 0.5 &&
          sanitizedTrack?.videoId === state.playback.track?.videoId &&
          (message.playback.playbackId === state.playbackPreparation.playbackId ||
            !message.playback.playbackId),
      );
      if (preservesPreparation) {
        return { changed: false, noOp: true };
      }

      const trackSwitched =
        sanitizedTrack?.videoId !== state.playback.track?.videoId;
      state.playback = {
        ...message.playback,
        track: sanitizedTrack,
        playbackId: trackSwitched
          ? createPlaybackId()
          : (message.playback.playbackId ?? state.playback.playbackId),
        positionSeconds: Math.max(
          0,
          message.playback.positionSeconds +
            (message.playback.paused ? 0 : observationAgeMs / 1_000),
        ),
        effectiveAtMs: nowMs,
      };
      delete state.playbackPreparation;
      return { changed: true };
    }

    case "playback.host_requeue": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      if (state.playback.track) {
        const observedTrack =
          message.track?.videoId === state.playback.track.videoId
            ? sanitizeTrack(message.track)
            : null;
        const requeuedTrack = observedTrack
          ? {
              ...state.playback.track,
              title: observedTrack.title ?? state.playback.track.title,
              artist: observedTrack.artist ?? state.playback.track.artist,
              thumbnailUrl:
                observedTrack.thumbnailUrl ??
                state.playback.track.thumbnailUrl,
              durationSeconds:
                observedTrack.durationSeconds ??
                state.playback.track.durationSeconds,
            }
          : state.playback.track;
        state.queue.unshift({
          id: createQueueId(),
          track: requeuedTrack,
          addedByParticipantId: participantId,
          addedAtMs: nowMs,
        });
      }
      state.playback = {
        track: null,
        paused: true,
        positionSeconds: 0,
        effectiveAtMs: nowMs,
      };
      delete state.playbackPreparation;
      return { changed: true };
    }

    case "playback.skip": {
      if (!canSkip(state, participantId)) {
        return {
          changed: false,
          error: {
            code: "forbidden",
            message: "Guests cannot skip unless the host enables guest skipping.",
          },
        };
      }
      if (!state.playback.track && state.queue.length === 0) {
        return { changed: false, noOp: true };
      }
      advanceQueue(
        state,
        nowMs,
        connectedParticipantIds,
        createPlaybackId,
      );
      return { changed: true };
    }

    case "queue.add": {
      if (!canAddToQueue(state, participantId)) {
        return {
          changed: false,
          error: {
            code: "forbidden",
            message: "Guests cannot add songs unless the host enables guest queue additions.",
          },
        };
      }
      const track = sanitizeTrack(message.track);
      if (!state.playback.track) {
        prepareTrack(
          state,
          track,
          nowMs,
          connectedParticipantIds,
          createPlaybackId,
        );
        return { changed: true };
      }
      if (limits && state.queue.length >= limits.maxQueueItems) {
        return {
          changed: false,
          error: {
            code: "queue_full",
            message: "The party queue is full.",
          },
        };
      }
      addQueueItem(state, track, participantId, nowMs, createQueueId());
      return { changed: true };
    }

    case "queue.remove": {
      const targetItem = state.queue.find(
        (item) => item.id === message.queueItemId,
      );
      const isOwnSubmission =
        targetItem?.addedByParticipantId === participantId;
      if (!isOwnSubmission && !canRemoveFromQueue(state, participantId)) {
        return {
          changed: false,
          error: {
            code: "forbidden",
            message:
              "Guests cannot remove songs unless the host enables guest queue removals.",
          },
        };
      }
      if (!targetItem) return { changed: false, noOp: true };
      state.queue = state.queue.filter((item) => item.id !== message.queueItemId);
      return { changed: true };
    }

    case "queue.clear": {
      const hostError = validateHost(state, participantId);
      if (hostError) return { changed: false, error: hostError };
      if (state.queue.length === 0) return { changed: false, noOp: true };
      state.queue = [];
      return { changed: true };
    }

    case "queue.reorder": {
      if (!canReorderQueue(state, participantId)) {
        return {
          changed: false,
          error: {
            code: "forbidden",
            message: "Guests cannot reorder songs unless the host enables guest queue additions.",
          },
        };
      }
      const changed = reorderQueue(state, message.queueItemIds);
      return changed ? { changed: true } : { changed: false, noOp: true };
    }
  }
}

export function markPlaybackReady(
  state: PartyRoomState,
  participantId: string,
  playbackId: string,
  nowMs: number,
): { changed: boolean; started: boolean } {
  const preparation = state.playbackPreparation;
  if (
    !preparation ||
    preparation.playbackId !== playbackId ||
    !preparation.eligibleParticipantIds.includes(participantId) ||
    preparation.readyParticipantIds.includes(participantId)
  ) {
    return { changed: false, started: false };
  }

  preparation.readyParticipantIds.push(participantId);
  return {
    changed: true,
    started: releasePreparedPlayback(state, nowMs),
  };
}

export function prunePreparationParticipant(
  state: PartyRoomState,
  participantId: string,
  nowMs: number,
): { changed: boolean; started: boolean } {
  const preparation = state.playbackPreparation;
  if (!preparation) return { changed: false, started: false };
  if (!preparation.eligibleParticipantIds.includes(participantId)) {
    return { changed: false, started: false };
  }
  preparation.eligibleParticipantIds = preparation.eligibleParticipantIds.filter(
    (id) => id !== participantId,
  );
  preparation.readyParticipantIds = preparation.readyParticipantIds.filter(
    (id) => id !== participantId,
  );
  return {
    changed: true,
    started: releasePreparedPlayback(state, nowMs),
  };
}

export function releasePreparedPlayback(
  state: PartyRoomState,
  nowMs: number,
): boolean {
  const preparation = state.playbackPreparation;
  if (!preparation) return false;
  if (state.playback.playbackId !== preparation.playbackId) {
    // Discard orphaned preparation state so the alarm scheduler cannot loop.
    delete state.playbackPreparation;
    return false;
  }
  const readyIds = new Set(preparation.readyParticipantIds);
  const everyoneReady = preparation.eligibleParticipantIds.every((id) =>
    readyIds.has(id),
  );
  if (!everyoneReady && nowMs < preparation.deadlineAtMs) return false;

  state.playback = {
    ...state.playback,
    paused: false,
    positionSeconds: 0,
    effectiveAtMs: nowMs + PLAYBACK_START_LEAD_MS,
  };
  delete state.playbackPreparation;
  return true;
}

export function upsertConnectedParticipant(
  state: PartyRoomState,
  participantId: string,
  displayName: string,
  nowMs: number,
): void {
  const existing = state.participants.find(
    (participant) => participant.participantId === participantId,
  );
  const isHost = participantId === state.hostParticipantId;

  if (existing) {
    existing.displayName = displayName;
    existing.lastSeenAtMs = nowMs;
    existing.connected = true;
    existing.role = isHost ? "host" : "guest";
    if (isHost) delete state.hostDisconnectedAtMs;
    return;
  }

  state.participants.push({
    participantId,
    displayName,
    role: isHost ? "host" : "guest",
    syncStatus: "ready_to_join",
    connected: true,
    connectedAtMs: nowMs,
    lastSeenAtMs: nowMs,
  });
}

export function markParticipantDisconnected(
  state: PartyRoomState,
  participantId: string,
  nowMs: number,
): boolean {
  const participant = state.participants.find(
    (candidate) => candidate.participantId === participantId,
  );
  if (participant) {
    participant.lastSeenAtMs = nowMs;
    participant.connected = false;
  }
  if (participantId !== state.hostParticipantId) return false;
  state.hostDisconnectedAtMs ??= nowMs;
  return true;
}

export function transferHost(
  state: PartyRoomState,
  connectedParticipantIds: Set<string>,
): boolean {
  if (state.hostDisconnectedAtMs === undefined) return false;
  if (connectedParticipantIds.has(state.hostParticipantId)) {
    delete state.hostDisconnectedAtMs;
    return true;
  }

  const candidates = state.participants
    .filter((participant) => connectedParticipantIds.has(participant.participantId))
    .filter((participant) => participant.participantId !== state.hostParticipantId);

  // Prefer already-synchronized listeners over unjoined guests so host transfer
  // does not immediately disrupt someone who has not clicked Join playback yet.
  const replacement =
    candidates
      .filter((participant) => participant.syncStatus === "in_sync")
      .sort((left, right) => left.connectedAtMs - right.connectedAtMs)[0] ??
    candidates.sort((left, right) => left.connectedAtMs - right.connectedAtMs)[0];

  if (!replacement) return false;

  state.hostParticipantId = replacement.participantId;
  delete state.hostDisconnectedAtMs;
  state.participants = state.participants.map((participant) => ({
    ...participant,
    role: participant.participantId === replacement.participantId ? "host" : "guest",
  }));
  return true;
}

export function addParticipant(
  state: PartyRoomState,
  participant: ParticipantState,
): void {
  state.participants.push(participant);
}

export function removeParticipant(
  state: PartyRoomState,
  participantId: string,
  connectedParticipantIds: Set<string> = new Set(),
  nowMs = Date.now(),
): boolean {
  const previousLength = state.participants.length;
  state.participants = state.participants.filter(
    (participant) => participant.participantId !== participantId,
  );
  if (state.participants.length === previousLength) return false;

  if (state.hostParticipantId === participantId) {
    const connectedCandidates = state.participants.filter((participant) =>
      connectedParticipantIds.has(participant.participantId),
    );
    const replacement =
      connectedCandidates
        .filter((participant) => participant.syncStatus === "in_sync")
        .sort((left, right) => left.connectedAtMs - right.connectedAtMs)[0] ??
      connectedCandidates.sort((left, right) => left.connectedAtMs - right.connectedAtMs)[0] ??
      state.participants
        .slice()
        .sort((left, right) => left.connectedAtMs - right.connectedAtMs)[0];

    if (replacement) {
      state.hostParticipantId = replacement.participantId;
      if (connectedParticipantIds.has(replacement.participantId)) {
        delete state.hostDisconnectedAtMs;
      } else {
        state.hostDisconnectedAtMs = nowMs;
      }
    } else {
      delete state.hostDisconnectedAtMs;
    }
  }

  state.participants = state.participants.map((participant) => ({
    ...participant,
    role: participant.participantId === state.hostParticipantId ? "host" : "guest",
  }));
  return true;
}

export function removeInactiveParticipants(
  state: PartyRoomState,
  connectedParticipantIds: Set<string>,
  nowMs: number,
  retentionMs: number,
): boolean {
  const previousLength = state.participants.length;
  state.participants = state.participants.filter((participant) => {
    if (participant.participantId === state.hostParticipantId) return true;
    if (connectedParticipantIds.has(participant.participantId)) return true;
    return nowMs - participant.lastSeenAtMs < retentionMs;
  });
  return state.participants.length !== previousLength;
}

function validateRevision(
  state: PartyRoomState,
  expectedRevision: number,
): RoomMutationError | null {
  if (expectedRevision === state.revision) return null;
  return {
    code: "stale_revision",
    message: "Room state changed. Refreshing snapshot.",
    includeSnapshot: true,
  };
}

function validateHost(
  state: PartyRoomState,
  participantId: string,
): RoomMutationError | null {
  if (participantId === state.hostParticipantId) return null;
  return {
    code: "forbidden",
    message: "This action is host-only.",
  };
}

function canAddToQueue(state: PartyRoomState, participantId: string): boolean {
  return (
    participantId === state.hostParticipantId ||
    state.permissions.guestsCanAddToQueue
  );
}

function canReorderQueue(state: PartyRoomState, participantId: string): boolean {
  return canAddToQueue(state, participantId);
}

function canRemoveFromQueue(state: PartyRoomState, participantId: string): boolean {
  return (
    participantId === state.hostParticipantId ||
    state.permissions.guestsCanRemoveFromQueue
  );
}

function canSkip(state: PartyRoomState, participantId: string): boolean {
  return participantId === state.hostParticipantId || state.permissions.guestsCanSkip;
}

function touchParticipant(
  state: PartyRoomState,
  participantId: string,
  nowMs: number,
): void {
  const participant = state.participants.find(
    (candidate) => candidate.participantId === participantId,
  );
  if (participant) participant.lastSeenAtMs = nowMs;
}

function updateParticipant(
  state: PartyRoomState,
  participantId: string,
  patch: Partial<ParticipantState>,
): void {
  state.participants = state.participants.map((participant) =>
    participant.participantId === participantId ? { ...participant, ...patch } : participant,
  );
}

function addQueueItem(
  state: PartyRoomState,
  track: Track,
  participantId: string,
  nowMs: number,
  queueItemId: string,
): void {
  const queueItem: QueueItem = {
    id: queueItemId,
    track,
    addedByParticipantId: participantId,
    addedAtMs: nowMs,
  };
  state.queue.push(queueItem);
}

function advanceQueue(
  state: PartyRoomState,
  nowMs: number,
  connectedParticipantIds: Set<string>,
  createPlaybackId: () => string,
): void {
  const next = state.queue.shift();
  if (next) {
    prepareTrack(
      state,
      next.track,
      nowMs,
      connectedParticipantIds,
      createPlaybackId,
    );
    return;
  }
  state.playback = {
    track: null,
    paused: true,
    positionSeconds: 0,
    effectiveAtMs: nowMs,
  };
  delete state.playbackPreparation;
}

function prepareTrack(
  state: PartyRoomState,
  track: Track,
  nowMs: number,
  connectedParticipantIds: Set<string>,
  createPlaybackId: () => string,
): void {
  const playbackId = createPlaybackId();
  const eligibleParticipantIds = preparationParticipants(
    state,
    connectedParticipantIds,
  );
  state.playback = {
    track,
    paused: true,
    positionSeconds: 0,
    effectiveAtMs: nowMs,
    playbackId,
  };

  if (eligibleParticipantIds.length === 0) {
    state.playback = {
      ...state.playback,
      paused: false,
      effectiveAtMs: nowMs + PLAYBACK_START_LEAD_MS,
    };
    delete state.playbackPreparation;
    return;
  }

  state.playbackPreparation = {
    playbackId,
    deadlineAtMs: nowMs + PLAYBACK_PREPARE_TIMEOUT_MS,
    eligibleParticipantIds,
    readyParticipantIds: [],
  } satisfies PlaybackPreparation;
}

function preparationParticipants(
  state: PartyRoomState,
  connectedParticipantIds: Set<string>,
): string[] {
  const hasConnectionSnapshot = connectedParticipantIds.size > 0;
  return state.participants
    .filter(
      (participant) =>
        participant.syncStatus === "in_sync" ||
        participant.syncStatus === "ready_to_resume" ||
        participant.syncStatus === "navigating",
    )
    .filter(
      (participant) =>
        !hasConnectionSnapshot ||
        connectedParticipantIds.has(participant.participantId),
    )
    .map((participant) => participant.participantId);
}

function reorderQueue(state: PartyRoomState, queueItemIds: string[]): boolean {
  const previousIds = state.queue.map((item) => item.id);
  const byId = new Map(state.queue.map((item) => [item.id, item]));
  const reordered: QueueItem[] = [];

  for (const id of new Set(queueItemIds)) {
    const item = byId.get(id);
    if (item) reordered.push(item);
  }

  const requestedIds = new Set(queueItemIds);
  const omitted = state.queue.filter((item) => !requestedIds.has(item.id));
  const nextQueue = [...reordered, ...omitted];
  const changed =
    nextQueue.length !== previousIds.length ||
    nextQueue.some((item, index) => item.id !== previousIds[index]);
  if (changed) state.queue = nextQueue;
  return changed;
}
