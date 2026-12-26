import { afterEach, describe, expect, it, vi } from "vitest";

import type { ConnectionState } from "./session-types";
import { PartyExpiredError } from "./party-api";
import { PartyClient } from "./party-client";

type SocketEvent = "open" | "message" | "error" | "close";
type SocketListener = (event: MessageEvent | CloseEvent | Event) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static readonly instances: FakeWebSocket[] = [];

  readonly sentMessages: string[] = [];
  private readonly listeners = new Map<SocketEvent, SocketListener[]>();
  readyState = FakeWebSocket.CONNECTING;

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: SocketEvent, listener: SocketListener): void {
    const typeListeners = this.listeners.get(type) ?? [];
    typeListeners.push(listener);
    this.listeners.set(type, typeListeners);
  }

  send(message: string): void {
    this.sentMessages.push(message);
  }

  receive(data: string): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data } as MessageEvent);
    }
  }

  close(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    const event = { code, reason } as CloseEvent;
    for (const listener of this.listeners.get("close") ?? []) listener(event);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    const event = {} as Event;
    for (const listener of this.listeners.get("open") ?? []) listener(event);
  }
}

describe("PartyClient clock synchronization, keepalive, and auth", () => {
  afterEach(() => {
    FakeWebSocket.instances.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("passes tickets via WebSocket subprotocol, uses zero-wake keepalive pings, and spaces clock samples", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const client = new PartyClient("party-id", async () => "socket-ticket");
    client.connect();
    await Promise.resolve();
    await Promise.resolve();

    const socket = FakeWebSocket.instances[0]!;
    expect(socket.url).not.toContain("ticket=");
    expect(socket.protocols).toEqual(["togethertune.v2", "ticket.socket-ticket"]);

    socket.open();
    // Initial sample sent immediately without redundant room.snapshot.request.
    expect(socket.sentMessages).toHaveLength(1);
    expect(JSON.parse(socket.sentMessages[0]!).type).toBe("clock.ping");

    // Remaining 4 initial samples are spaced 300ms apart (not in one burst).
    await vi.advanceTimersByTimeAsync(1_200);
    expect(
      socket.sentMessages.filter((m) => m !== "ping" && JSON.parse(m).type === "clock.ping"),
    ).toHaveLength(5);

    // Within Chrome's 30s SW idle window, sends lightweight auto-response "ping".
    await vi.advanceTimersByTimeAsync(23_000);
    expect(socket.sentMessages).toContain("ping");
    // Auto-response "pong" is ignored cleanly without protocol errors.
    const errors: string[] = [];
    client.onError((msg) => errors.push(msg));
    socket.receive("pong");
    expect(errors).toEqual([]);

    // Next clock.ping refresh occurs at 90s rather than every 20s.
    await vi.advanceTimersByTimeAsync(68_000);
    expect(
      socket.sentMessages.filter((m) => m !== "ping" && JSON.parse(m).type === "clock.ping"),
    ).toHaveLength(6);

    const sentCountAtDisconnect = socket.sentMessages.length;
    client.disconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.sentMessages).toHaveLength(sentCountAtDisconnect);
  });

  it("deduplicates queued offline status messages so reconnect only sends the latest state", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const client = new PartyClient("party-id", async () => "socket-ticket");
    client.send({ type: "participant.status", syncStatus: "navigating" });
    client.send({ type: "participant.status", syncStatus: "out_of_sync" });
    client.send({ type: "participant.status", syncStatus: "in_sync" });

    client.connect();
    await Promise.resolve();
    await Promise.resolve();
    const socket = FakeWebSocket.instances[0]!;
    socket.open();

    const statuses = socket.sentMessages
      .filter((m) => m !== "ping")
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "participant.status");
    expect(statuses).toEqual([{ type: "participant.status", syncStatus: "in_sync" }]);
    client.disconnect();
  });

  it("schedules reconnect alarms so MV3 SW suspension does not stall reconnection", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const onScheduleReconnectAlarm = vi.fn();
    const onClearReconnectAlarm = vi.fn();
    const client = new PartyClient(
      "party-id",
      async () => {
        throw new Error("Offline");
      },
      { onScheduleReconnectAlarm, onClearReconnectAlarm },
    );

    client.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(onScheduleReconnectAlarm).toHaveBeenCalledTimes(1);
    client.disconnect();
    expect(onClearReconnectAlarm).toHaveBeenCalled();
  });

  it("marks invalid participant credentials as an expired session", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const states: ConnectionState[] = [];
    const client = new PartyClient("party-id", async () => {
      throw new PartyExpiredError("Participant is no longer active");
    });
    client.onConnectionState((state) => states.push(state));

    client.connect();
    await Promise.resolve();
    await Promise.resolve();

    expect(states).toEqual(["connecting", "expired"]);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("stops presenting an endless reconnect after two minutes", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const states: ConnectionState[] = [];
    const client = new PartyClient("party-id", async () => {
      throw new Error("Network unavailable");
    });
    client.onConnectionState((state) => states.push(state));

    client.connect();
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(122_000);

    expect(states).toContain("failed");
    client.disconnect();
  });

  it("times out a WebSocket that never opens and retries", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const states: ConnectionState[] = [];
    const client = new PartyClient("party-id", async () => "socket-ticket");
    client.onConnectionState((state) => states.push(state));

    client.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10_000);

    expect(states).toContain("reconnecting");
    client.disconnect();
  });
});
