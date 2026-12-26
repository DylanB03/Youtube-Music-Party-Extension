export type ParticipantRole = "host" | "guest";

export type SyncStatus =
  | "not_joined"
  | "ready_to_join"
  | "ready_to_resume"
  | "navigating"
  | "reconnecting"
  | "connection_failed"
  | "in_sync"
  | "out_of_sync"
  | "track_unavailable";

export type RoomPermissions = {
  guestsCanSkip: boolean;
  guestsCanAddToQueue: boolean;
  guestsCanRemoveFromQueue: boolean;
};

type LegacyRoomPermissions = Omit<
  RoomPermissions,
  "guestsCanRemoveFromQueue"
> &
  Partial<Pick<RoomPermissions, "guestsCanRemoveFromQueue">>;

export type Track = {
  videoId: string;
  title?: string;
  artist?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
};

export const trackFieldLimits = {
  videoId: 128,
  title: 200,
  artist: 200,
  thumbnailUrl: 2_048,
} as const;

const MAX_TRACK_DURATION_SECONDS = 86_400 * 7;
const MAX_QUEUE_REORDER_ITEMS = 500;
const SAFE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_THUMBNAIL_HOSTS = [
  "i.ytimg.com",
  "i9.ytimg.com",
  "lh3.googleusercontent.com",
  "yt3.ggpht.com",
  "yt3.googleusercontent.com",
  "music.youtube.com",
] as const;
const ALLOWED_THUMBNAIL_SUFFIXES = [
  ".ytimg.com",
  ".googleusercontent.com",
  ".ggpht.com",
] as const;

export type QueueItem = {
  id: string;
  track: Track;
  addedByParticipantId: string;
  addedAtMs: number;
};

export type PartyPlaybackState = {
  track: Track | null;
  paused: boolean;
  positionSeconds: number;
  effectiveAtMs: number;
  playbackId?: string;
};

export type PlaybackPreparation = {
  playbackId: string;
  deadlineAtMs: number;
  eligibleParticipantIds: string[];
  readyParticipantIds: string[];
};

export type ParticipantState = {
  participantId: string;
  displayName: string;
  role: ParticipantRole;
  syncStatus: SyncStatus;
  connected?: boolean;
  connectedAtMs: number;
  lastSeenAtMs: number;
};

export type PartyRoomState = {
  roomId: string;
  revision: number;
  protocolVersion?: number;
  hostParticipantId: string;
  permissions: RoomPermissions;
  playback: PartyPlaybackState;
  playbackPreparation?: PlaybackPreparation;
  queue: QueueItem[];
  participants: ParticipantState[];
  inviteCode?: string;
  hostDisconnectedAtMs?: number;
  createdAtMs?: number;
  lastActivityAtMs?: number;
  expiresAtMs?: number;
};

export type LocalPlaybackState = {
  track: Track | null;
  paused: boolean;
  positionSeconds: number;
  durationSeconds?: number;
  buffering: boolean;
  playbackRate?: number;
  interruption?: "advertisement" | "unavailable";
};

export type LocalPlaybackEvent =
  | {
      type: "local.play";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.pause";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.seek";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.ended";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.buffering";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.track_changed";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.progress";
      playback: LocalPlaybackState;
    }
  | {
      type: "local.interruption";
      playback: LocalPlaybackState;
    };

export type TabSyncTarget = {
  active: boolean;
  role: ParticipantRole;
  syncStatus: SyncStatus;
  playback: PartyPlaybackState | null;
  preparingPlaybackId: string | null;
  serverClockOffsetMs: number;
};

export type CreateRoomRequest = {
  displayName: string;
  initialPlayback?: PartyPlaybackState;
};

export type CreateRoomResponse = {
  roomId: string;
  inviteCode: string;
  inviteUrl: string;
  participantId: string;
  participantToken: string;
};

export type JoinRoomRequest = {
  inviteCode: string;
  displayName: string;
};

export type JoinRoomResponse = {
  roomId: string;
  inviteCode: string;
  participantId: string;
  participantToken: string;
};

export type ConnectionTicketResponse = {
  ticket: string;
  expiresAtMs: number;
};

export type ResolveCodeResponse = {
  roomId: string;
  inviteCode: string;
};

export type PendingInvite = {
  inviteCode: string;
  receivedAtMs: number;
};

export type ClientMessage =
  | {
      type: "clock.ping";
      clientSentAtMs: number;
    }
  | {
      type: "room.snapshot.request";
    }
  | {
      type: "participant.status";
      syncStatus: SyncStatus;
    }
  | {
      type: "playback.ready";
      playbackId: string;
    }
  | {
      type: "participant.leave";
      operationId: string;
      expectedRevision: number;
    }
  | {
      type: "participant.kick";
      operationId: string;
      targetParticipantId: string;
      expectedRevision: number;
    }
  | {
      type: "host.transfer";
      operationId: string;
      targetParticipantId: string;
      expectedRevision: number;
    }
  | {
      type: "permissions.update";
      operationId: string;
      permissions: RoomPermissions;
      expectedRevision: number;
    }
  | {
      type: "playback.host_state";
      operationId: string;
      playback: PartyPlaybackState;
      expectedRevision: number;
    }
  | {
      type: "playback.skip";
      operationId: string;
      expectedRevision: number;
    }
  | {
      type: "playback.host_requeue";
      operationId: string;
      track?: Track;
      expectedRevision: number;
    }
  | {
      type: "queue.add";
      operationId: string;
      track: Track;
      expectedRevision: number;
    }
  | {
      type: "queue.remove";
      operationId: string;
      queueItemId: string;
      expectedRevision: number;
    }
  | {
      type: "queue.clear";
      operationId: string;
      expectedRevision: number;
    }
  | {
      type: "queue.reorder";
      operationId: string;
      queueItemIds: string[];
      expectedRevision: number;
    };

export type ServerMessage =
  | {
      type: "clock.pong";
      clientSentAtMs: number;
      serverSentAtMs: number;
    }
  | {
      type: "room.snapshot";
      state: PartyRoomState;
    }
  | {
      type: "room.error";
      code: string;
      message: string;
    }
  | {
      type: "operation.result";
      operationId: string;
      accepted: boolean;
      revision: number;
      error?: {
        code: string;
        message: string;
      };
    };

export type ExtensionRequest =
  | {
      type: "party.create";
      displayName: string;
    }
  | {
      type: "party.join";
      inviteCode: string;
      displayName: string;
    }
  | {
      type: "party.leave";
    }
  | {
      type: "party.getState";
    }
  | {
      type: "party.prepareInvite";
      inviteCode: string;
    }
  | {
      type: "party.getPendingInvite";
    }
  | {
      type: "party.clearPendingInvite";
    }
  | {
      type: "party.joinPlayback";
    }
  | {
      type: "party.rejoinPlayback";
    }
  | {
      type: "party.resumePlayback";
    }
  | {
      type: "party.bindCurrentTab";
    }
  | {
      type: "party.hostPlayPause";
      paused: boolean;
    }
  | {
      type: "party.hostSeek";
      positionSeconds: number;
    }
  | {
      type: "party.updatePermissions";
      permissions: RoomPermissions;
    }
  | {
      type: "party.kickParticipant";
      participantId: string;
    }
  | {
      type: "party.transferHost";
      participantId: string;
    }
  | {
      type: "party.queueAdd";
      track: Track;
    }
  | {
      type: "party.queueRemove";
      queueItemId: string;
    }
  | {
      type: "party.queueClear";
    }
  | {
      type: "party.queueReorder";
      queueItemIds: string[];
    }
  | {
      type: "party.skip";
    }
  | {
      type: "content.getPlayback";
    }
  | {
      type: "content.applyPlayback";
      playback: PartyPlaybackState;
      commandId?: string;
    }
  | {
      type: "content.adjustPlaybackRate";
      playbackRate: number;
      durationMs: number;
      commandId?: string;
    }
  | {
      type: "content.cancelPlayback";
      commandId: string;
    }
  | {
      type: "content.setSyncTarget";
      target: TabSyncTarget | null;
    }
  | {
      type: "content.getContextSong";
    }
  | {
      type: "content.getDiagnostics";
    }
  | {
      type: "content.ready";
    }
  | {
      type: "content.localPlaybackEvent";
      event: LocalPlaybackEvent;
    };

export type ExtensionResponse<T = unknown> =
  | {
      ok: true;
      data: T;
    }
  | {
      ok: false;
      error: string;
    };

export function isSafeThumbnailUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > trackFieldLimits.thumbnailUrl) {
    return false;
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return (
      (ALLOWED_THUMBNAIL_HOSTS as readonly string[]).includes(host) ||
      ALLOWED_THUMBNAIL_SUFFIXES.some((suffix) => host.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

export function sanitizeTrack(track: Track): Track {
  const sanitized: Track = {
    videoId: track.videoId.trim(),
  };
  const title = track.title?.trim();
  if (title) sanitized.title = title.slice(0, trackFieldLimits.title);
  const artist = track.artist?.trim();
  if (artist) sanitized.artist = artist.slice(0, trackFieldLimits.artist);
  if (track.thumbnailUrl && isSafeThumbnailUrl(track.thumbnailUrl)) {
    sanitized.thumbnailUrl = track.thumbnailUrl;
  }
  if (
    track.durationSeconds !== undefined &&
    isFiniteNumber(track.durationSeconds) &&
    track.durationSeconds >= 0 &&
    track.durationSeconds <= MAX_TRACK_DURATION_SECONDS
  ) {
    sanitized.durationSeconds = track.durationSeconds;
  }
  return sanitized;
}

export function isTrack(value: unknown): value is Track {
  if (!value || typeof value !== "object") return false;
  const track = value as Track;
  return (
    typeof track.videoId === "string" &&
    SAFE_VIDEO_ID_PATTERN.test(track.videoId) &&
    isBoundedOptionalString(track.title, trackFieldLimits.title) &&
    isBoundedOptionalString(track.artist, trackFieldLimits.artist) &&
    (track.thumbnailUrl === undefined || isSafeThumbnailUrl(track.thumbnailUrl)) &&
    (track.durationSeconds === undefined ||
      (isFiniteNumber(track.durationSeconds) &&
        track.durationSeconds >= 0 &&
        track.durationSeconds <= MAX_TRACK_DURATION_SECONDS))
  );
}

export function isRoomPermissions(value: unknown): value is RoomPermissions {
  if (!value || typeof value !== "object") return false;
  const permissions = value as LegacyRoomPermissions;
  return (
    typeof permissions.guestsCanSkip === "boolean" &&
    typeof permissions.guestsCanAddToQueue === "boolean" &&
    (permissions.guestsCanRemoveFromQueue === undefined ||
      typeof permissions.guestsCanRemoveFromQueue === "boolean")
  );
}

export function isSyncStatus(value: unknown): value is SyncStatus {
  return (
    value === "not_joined" ||
    value === "ready_to_join" ||
    value === "ready_to_resume" ||
    value === "navigating" ||
    value === "reconnecting" ||
    value === "connection_failed" ||
    value === "in_sync" ||
    value === "out_of_sync" ||
    value === "track_unavailable"
  );
}

export function isPartyPlaybackState(value: unknown): value is PartyPlaybackState {
  if (!value || typeof value !== "object") return false;
  const playback = value as PartyPlaybackState;
  return (
    (playback.track === null || isTrack(playback.track)) &&
    typeof playback.paused === "boolean" &&
    isFiniteNumber(playback.positionSeconds) &&
    playback.positionSeconds >= 0 &&
    playback.positionSeconds <= MAX_TRACK_DURATION_SECONDS &&
    isFiniteNumber(playback.effectiveAtMs) &&
    playback.effectiveAtMs >= 0 &&
    isBoundedOptionalString(playback.playbackId, 256)
  );
}

export function isClientMessage(value: unknown): value is ClientMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<ClientMessage> & Record<string, unknown>;

  switch (message.type) {
    case "clock.ping":
      return isFiniteNumber(message.clientSentAtMs);

    case "room.snapshot.request":
      return true;

    case "participant.status":
      return isSyncStatus(message.syncStatus);

    case "playback.ready":
      return isBoundedString(message.playbackId, 256, true);

    case "participant.leave":
      return isOperationId(message.operationId) && isRevision(message.expectedRevision);

    case "participant.kick":
      return (
        isOperationId(message.operationId) &&
        isBoundedString(message.targetParticipantId, 256, true) &&
        isRevision(message.expectedRevision)
      );

    case "host.transfer":
      return (
        isOperationId(message.operationId) &&
        isBoundedString(message.targetParticipantId, 256, true) &&
        isRevision(message.expectedRevision)
      );

    case "permissions.update":
      return (
        isOperationId(message.operationId) &&
        isRoomPermissions(message.permissions) &&
        isRevision(message.expectedRevision)
      );

    case "playback.host_state":
      return (
        isOperationId(message.operationId) &&
        isPartyPlaybackState(message.playback) &&
        isRevision(message.expectedRevision)
      );

    case "playback.skip":
      return isOperationId(message.operationId) && isRevision(message.expectedRevision);

    case "playback.host_requeue":
      return (
        isOperationId(message.operationId) &&
        (message.track === undefined || isTrack(message.track)) &&
        isRevision(message.expectedRevision)
      );

    case "queue.add":
      return (
        isOperationId(message.operationId) &&
        isTrack(message.track) &&
        isRevision(message.expectedRevision)
      );

    case "queue.remove":
      return (
        isOperationId(message.operationId) &&
        isBoundedString(message.queueItemId, 256, true) &&
        isRevision(message.expectedRevision)
      );

    case "queue.clear":
      return isOperationId(message.operationId) && isRevision(message.expectedRevision);

    case "queue.reorder":
      return (
        isOperationId(message.operationId) &&
        Array.isArray(message.queueItemIds) &&
        message.queueItemIds.length <= MAX_QUEUE_REORDER_ITEMS &&
        message.queueItemIds.every((id) => isBoundedString(id, 256, true)) &&
        isRevision(message.expectedRevision)
      );

    default:
      return false;
  }
}

export function isServerMessage(value: unknown): value is ServerMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<ServerMessage> & Record<string, unknown>;

  switch (message.type) {
    case "clock.pong":
      return (
        isFiniteNumber(message.clientSentAtMs) &&
        isFiniteNumber(message.serverSentAtMs)
      );

    case "room.snapshot":
      return isPartyRoomState(message.state);

    case "room.error":
      return (
        isBoundedString(message.code, 128, true) &&
        isBoundedString(message.message, 1_000, true)
      );

    case "operation.result":
      return (
        isOperationId(message.operationId) &&
        typeof message.accepted === "boolean" &&
        isRevision(message.revision) &&
        (message.error === undefined || isOperationError(message.error))
      );

    default:
      return false;
  }
}

export function defaultPermissions(): RoomPermissions {
  return {
    guestsCanSkip: false,
    guestsCanAddToQueue: true,
    guestsCanRemoveFromQueue: false,
  };
}

export function normalizeRoomPermissions(
  permissions: LegacyRoomPermissions,
): RoomPermissions {
  return {
    ...defaultPermissions(),
    ...permissions,
  };
}

export function emptyPlayback(nowMs = Date.now()): PartyPlaybackState {
  return {
    track: null,
    paused: true,
    positionSeconds: 0,
    effectiveAtMs: nowMs,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function isPartyRoomState(value: unknown): value is PartyRoomState {
  if (!value || typeof value !== "object") return false;
  const room = value as PartyRoomState;
  return (
    isBoundedString(room.roomId, 256, true) &&
    isRevision(room.revision) &&
    (room.protocolVersion === undefined || isRevision(room.protocolVersion)) &&
    isBoundedString(room.hostParticipantId, 256, true) &&
    isRoomPermissions(room.permissions) &&
    isPartyPlaybackState(room.playback) &&
    (room.playbackPreparation === undefined ||
      isPlaybackPreparation(room.playbackPreparation)) &&
    Array.isArray(room.queue) &&
    room.queue.every(isQueueItem) &&
    Array.isArray(room.participants) &&
    room.participants.every(isParticipantState) &&
    isBoundedOptionalString(room.inviteCode, 128) &&
    isOptionalFiniteNumber(room.hostDisconnectedAtMs) &&
    isOptionalFiniteNumber(room.createdAtMs) &&
    isOptionalFiniteNumber(room.lastActivityAtMs) &&
    isOptionalFiniteNumber(room.expiresAtMs)
  );
}

function isPlaybackPreparation(value: unknown): value is PlaybackPreparation {
  if (!value || typeof value !== "object") return false;
  const preparation = value as PlaybackPreparation;
  return (
    isBoundedString(preparation.playbackId, 256, true) &&
    isFiniteNumber(preparation.deadlineAtMs) &&
    Array.isArray(preparation.eligibleParticipantIds) &&
    preparation.eligibleParticipantIds.every((id) =>
      isBoundedString(id, 256, true),
    ) &&
    Array.isArray(preparation.readyParticipantIds) &&
    preparation.readyParticipantIds.every((id) =>
      isBoundedString(id, 256, true),
    )
  );
}

function isQueueItem(value: unknown): value is QueueItem {
  if (!value || typeof value !== "object") return false;
  const item = value as QueueItem;
  return (
    isBoundedString(item.id, 256, true) &&
    isTrack(item.track) &&
    isBoundedString(item.addedByParticipantId, 256, true) &&
    isFiniteNumber(item.addedAtMs)
  );
}

function isParticipantState(value: unknown): value is ParticipantState {
  if (!value || typeof value !== "object") return false;
  const participant = value as ParticipantState;
  return (
    isBoundedString(participant.participantId, 256, true) &&
    isBoundedString(participant.displayName, 200, true) &&
    (participant.role === "host" || participant.role === "guest") &&
    isSyncStatus(participant.syncStatus) &&
    (participant.connected === undefined || typeof participant.connected === "boolean") &&
    isFiniteNumber(participant.connectedAtMs) &&
    isFiniteNumber(participant.lastSeenAtMs)
  );
}

function isOperationError(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const operationError = value as { code?: unknown; message?: unknown };
  return (
    isBoundedString(operationError.code, 128, true) &&
    isBoundedString(operationError.message, 1_000, true)
  );
}

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isBoundedString(
  value: unknown,
  maxLength: number,
  requireContent: boolean,
): value is string {
  if (typeof value !== "string" || value.length > maxLength) return false;
  return !requireContent || value.length > 0;
}

function isBoundedOptionalString(
  value: unknown,
  maxLength: number,
): value is string | undefined {
  return value === undefined || isBoundedString(value, maxLength, false);
}
