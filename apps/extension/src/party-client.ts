import {
  MonotonicClockEstimator,
  type ClientMessage,
  type PartyRoomState,
} from "@ytm-party/shared";
import { wsUrl } from "./config";
import { PendingOperationRegistry } from "./pending-operations";
import { parseServerMessage } from "./server-message";
import type {
  ConnectionState,
  MutationMessage,
  OperationResult,
} from "./session-types";

type Listener = (state: PartyRoomState) => void;
type ErrorListener = (message: string) => void;
type ConnectionStateListener = (state: ConnectionState) => void;

type PartyClientOptions = {
  onScheduleReconnectAlarm?: (delayMs: number) => void;
  onClearReconnectAlarm?: () => void;
};

const OPERATION_TIMEOUT_MS = 15_000;
// Keep Chrome's 30s MV3 service-worker idle window alive via Cloudflare's
// zero-cost WebSocket auto-response ("ping" -> "pong", 0 DO wakes/writes).
const KEEPALIVE_INTERVAL_MS = 24_000;
const INITIAL_CLOCK_SAMPLE_COUNT = 5;
const INITIAL_CLOCK_SAMPLE_SPACING_MS = 300;
const CLOCK_RESYNC_INTERVAL_MS = 90_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;
const RECONNECT_FAILURE_AFTER_MS = 2 * 60_000;

export class PartyClient {
  private socket: WebSocket | null = null;
  private latestState: PartyRoomState | null = null;
  private listeners = new Set<Listener>();
  private errorListeners = new Set<ErrorListener>();
  private connectionStateListeners = new Set<ConnectionStateListener>();
  private pendingOperations: PendingOperationRegistry;
  // Deduplicated pending slots replace unbounded offline queues.
  private pendingStatus: Extract<ClientMessage, { type: "participant.status" }> | null =
    null;
  private pendingReady: Extract<ClientMessage, { type: "playback.ready" }> | null =
    null;
  private pendingSnapshotRequest = false;
  private intentionallyClosed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setTimeout> | null = null;
  private clockSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private socketOpenTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectStartedAtMs: number | null = null;
  private opening = false;
  private readonly clockEstimator = new MonotonicClockEstimator();

  constructor(
    private readonly roomId: string,
    private readonly requestConnectionTicket: () => Promise<string>,
    private readonly options: PartyClientOptions = {},
  ) {
    this.pendingOperations = new PendingOperationRegistry(
      OPERATION_TIMEOUT_MS,
      () => {
        this.emitError("A party action timed out. Refreshing the room state...");
        this.send({ type: "room.snapshot.request" });
      },
    );
  }

  get clockOffsetMs(): number {
    return this.clockEstimator.wallClockOffsetMs(monotonicNow(), Date.now());
  }

  connect(): void {
    if (
      this.opening ||
      (this.socket && this.socket.readyState <= WebSocket.OPEN)
    ) {
      return;
    }
    this.intentionallyClosed = false;
    this.clearReconnectTimers();
    this.emitConnectionState(
      this.reconnectAttempt > 0 ? this.reconnectState() : "connecting",
    );
    this.opening = true;
    void this.openSocket();
  }

  retryReconnectNow(): void {
    if (this.intentionallyClosed) return;
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    this.clearReconnectTimers();
    this.connect();
  }

  private async openSocket(): Promise<void> {
    let ticket: string;
    try {
      ticket = await this.requestConnectionTicket();
    } catch (error) {
      this.opening = false;
      if (error instanceof Error && error.name === "PartyExpiredError") {
        this.intentionallyClosed = true;
        this.clearReconnectTimers();
        this.emitError("This party has expired. Create or join another party.");
        this.emitConnectionState("expired");
        return;
      }
      this.emitError("Could not authorize the party connection.");
      this.scheduleReconnect();
      return;
    }

    if (this.intentionallyClosed) {
      this.opening = false;
      return;
    }

    // Pass the one-use connection ticket via WebSocket subprotocol instead of
    // URL query parameters so it does not leak into HTTP/observability URL logs.
    const url = wsUrl(`/rooms/${encodeURIComponent(this.roomId)}/connect`);
    let socket: WebSocket;
    try {
      socket = new WebSocket(url, ["togethertune.v2", `ticket.${ticket}`]);
    } catch {
      this.opening = false;
      this.emitError("Party connection failed.");
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.clearSocketOpenTimer();
      this.clearReconnectTimers();
      this.opening = false;
      this.reconnectAttempt = 0;
      this.reconnectStartedAtMs = null;
      this.clockEstimator.reset();
      this.emitConnectionState("connected");
      this.resendPendingOperations();
      this.flushPendingMessages();
      this.scheduleKeepalive();
      this.runSpacedClockSync(INITIAL_CLOCK_SAMPLE_COUNT);
    });
    socket.addEventListener("message", (event) => this.handleMessage(event.data));
    socket.addEventListener("error", () =>
      this.emitError("Party connection failed."),
    );
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.clearSocketOpenTimer();
      this.clearActiveSocketTimers();
      this.opening = false;
      this.socket = null;
      if (
        (event.code === 1001 && event.reason === "Party expired") ||
        (event.code === 1008 && event.reason === "Removed by host")
      ) {
        this.intentionallyClosed = true;
        this.clearReconnectTimers();
        this.emitError(
          event.code === 1008
            ? "You were removed from the party by the host."
            : "This party has expired. Create or join another party.",
        );
        this.emitConnectionState("expired");
        return;
      }
      if (!this.intentionallyClosed) {
        this.emitError("Party connection closed. Reconnecting...");
        this.scheduleReconnect();
      }
    });
    this.socketOpenTimer = setTimeout(() => {
      if (this.socket !== socket || socket.readyState !== WebSocket.CONNECTING) {
        return;
      }
      this.socket = null;
      this.opening = false;
      this.emitError("Party connection timed out.");
      socket.close();
      this.scheduleReconnect();
    }, SOCKET_OPEN_TIMEOUT_MS);
  }

  disconnect(): void {
    this.intentionallyClosed = true;
    this.opening = false;
    this.clearReconnectTimers();
    this.clearActiveSocketTimers();
    this.clearSocketOpenTimer();
    this.reconnectStartedAtMs = null;
    this.socket?.close();
    this.socket = null;
    this.pendingStatus = null;
    this.pendingReady = null;
    this.pendingSnapshotRequest = false;
    this.clockEstimator.reset();
    this.pendingOperations.rejectAll(new Error("Party connection was closed."));
    this.emitConnectionState("closed");
  }

  onSnapshot(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.latestState) listener(this.latestState);
    return () => this.listeners.delete(listener);
  }

  onError(listener: ErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  onConnectionState(listener: ConnectionStateListener): () => void {
    this.connectionStateListeners.add(listener);
    return () => this.connectionStateListeners.delete(listener);
  }

  send(message: ClientMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      if (message.type === "participant.status") {
        this.pendingStatus = message;
      } else if (message.type === "playback.ready") {
        this.pendingReady = message;
      } else if (message.type === "room.snapshot.request") {
        this.pendingSnapshotRequest = true;
      }
      return;
    }
    this.socket.send(JSON.stringify(message));
  }

  async sendOperation(message: MutationMessage): Promise<OperationResult> {
    const result = this.pendingOperations.create(message);
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
    return result;
  }

  private handleMessage(raw: unknown): void {
    // Ignore Cloudflare's zero-cost WebSocket hibernation auto-response pong.
    if (raw === "pong") return;

    const message = parseServerMessage(raw);
    if (!message) {
      this.emitError("The party sent an invalid message. Reconnecting...");
      this.socket?.close(1002, "Invalid party protocol message");
      return;
    }

    if (message.type === "room.snapshot") {
      this.latestState = message.state;
      for (const listener of this.listeners) listener(message.state);
      return;
    }

    if (message.type === "room.error") {
      this.emitError(message.message);
      return;
    }

    if (message.type === "operation.result") {
      this.pendingOperations.resolve(message);
      return;
    }

    if (message.type === "clock.pong") {
      this.clockEstimator.recordSample(
        message.clientSentAtMs,
        monotonicNow(),
        message.serverSentAtMs,
      );
    }
  }

  private scheduleKeepalive(): void {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    this.keepaliveTimer = setTimeout(() => {
      this.keepaliveTimer = null;
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.socket.send("ping");
        this.scheduleKeepalive();
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  private runSpacedClockSync(remainingSamples: number): void {
    if (this.clockSyncTimer) clearTimeout(this.clockSyncTimer);
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;

    this.send({ type: "clock.ping", clientSentAtMs: monotonicNow() });
    const nextDelayMs =
      remainingSamples > 1
        ? INITIAL_CLOCK_SAMPLE_SPACING_MS
        : CLOCK_RESYNC_INTERVAL_MS;
    const nextCount = remainingSamples > 1 ? remainingSamples - 1 : 1;

    this.clockSyncTimer = setTimeout(() => {
      this.clockSyncTimer = null;
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.runSpacedClockSync(nextCount);
      }
    }, nextDelayMs);
  }

  private scheduleReconnect(): void {
    if (this.intentionallyClosed || this.reconnectTimer) return;
    this.reconnectStartedAtMs ??= Date.now();
    this.reconnectAttempt += 1;
    const exponentialDelay = 500 * 2 ** Math.min(this.reconnectAttempt - 1, 6);
    const jitter = Math.floor(Math.random() * 250);
    const delayMs = Math.min(exponentialDelay + jitter, 30_000);
    const state = this.reconnectState();
    if (state === "failed") {
      this.emitError(
        "Reconnection is taking longer than expected. Automatic retries will continue.",
      );
    }
    this.emitConnectionState(state);
    this.options.onScheduleReconnectAlarm?.(delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private reconnectState(): Extract<ConnectionState, "reconnecting" | "failed"> {
    return this.reconnectStartedAtMs !== null &&
      Date.now() - this.reconnectStartedAtMs >= RECONNECT_FAILURE_AFTER_MS
      ? "failed"
      : "reconnecting";
  }

  private clearReconnectTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.options.onClearReconnectAlarm?.();
  }

  private clearActiveSocketTimers(): void {
    if (this.keepaliveTimer) clearTimeout(this.keepaliveTimer);
    this.keepaliveTimer = null;
    if (this.clockSyncTimer) clearTimeout(this.clockSyncTimer);
    this.clockSyncTimer = null;
  }

  private clearSocketOpenTimer(): void {
    if (this.socketOpenTimer) clearTimeout(this.socketOpenTimer);
    this.socketOpenTimer = null;
  }

  private resendPendingOperations(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.pendingOperations.resend((message) => {
      this.socket?.send(JSON.stringify(message));
    });
  }

  private flushPendingMessages(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    if (this.pendingStatus) {
      const status = this.pendingStatus;
      this.pendingStatus = null;
      this.socket.send(JSON.stringify(status));
    }
    if (this.pendingReady) {
      const ready = this.pendingReady;
      this.pendingReady = null;
      this.socket.send(JSON.stringify(ready));
    }
    if (this.pendingSnapshotRequest) {
      this.pendingSnapshotRequest = false;
      this.socket.send(JSON.stringify({ type: "room.snapshot.request" }));
    }
  }

  private emitError(message: string): void {
    for (const listener of this.errorListeners) listener(message);
  }

  private emitConnectionState(state: ConnectionState): void {
    for (const listener of this.connectionStateListeners) listener(state);
  }
}

function monotonicNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}
