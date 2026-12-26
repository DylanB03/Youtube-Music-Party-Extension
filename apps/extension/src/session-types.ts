import type {
  ClientMessage,
  PartyRoomState,
  ServerMessage,
  SyncStatus,
} from "@ytm-party/shared";

export type PartyConnection = {
  readonly clockOffsetMs: number;
  connect(): void;
  disconnect(): void;
  retryReconnectNow?(): void;
  onSnapshot(listener: (state: PartyRoomState) => void): () => void;
  onError(listener: (message: string) => void): () => void;
  onConnectionState(listener: (state: ConnectionState) => void): () => void;
  send(message: ClientMessage): void;
  sendOperation(message: MutationMessage): Promise<OperationResult>;
};

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed"
  | "closed"
  | "expired";

export type MutationMessage = Extract<ClientMessage, { operationId: string }>;
export type OperationResult = Extract<ServerMessage, { type: "operation.result" }>;

export type StoredSession = {
  partyTabId?: number | null;
  roomId: string;
  participantId: string;
  participantToken: string;
  displayName: string;
  localSyncStatus: SyncStatus;
};

export type ActiveSession = StoredSession & {
  client: PartyConnection;
  state: PartyRoomState | null;
  resumeSyncStatus: SyncStatus;
  lastError?: string;
};

export type SessionView = {
  roomId: string | null;
  inviteUrl?: string;
  partyTabId?: number | null;
  participantId: string | null;
  displayName: string | null;
  localSyncStatus: SyncStatus;
  state: PartyRoomState | null;
  lastError?: string;
};
