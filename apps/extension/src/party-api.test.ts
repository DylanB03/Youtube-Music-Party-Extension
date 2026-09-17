import { afterEach, describe, expect, it, vi } from "vitest";
import { PartyApi, PartyApiError, PartyExpiredError } from "./party-api";

describe("party API session recovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["create", "join"])("bounds a stalled %s and allows a subsequent retry", async (action) => {
    vi.useFakeTimers();
    // Node's native AbortSignal timer does not use Vitest's fake clock.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
      return controller.signal;
    });
    const fetchMock = vi.fn((_url, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new PartyApi();
    const request = () => action === "create"
      ? api.createRoom("Listener", { track: null, paused: true, positionSeconds: 0, effectiveAtMs: Date.now() })
      : api.joinRoom("ABC123", "Listener");
    const rejected = expect(request()).rejects.toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10_000);
    await rejected;
    fetchMock.mockResolvedValueOnce(Response.json({ roomId: "retry-room" }));
    await expect(request()).resolves.toMatchObject({ roomId: "retry-room" });
  });

  it.each(["create", "join"])("allows a delayed %s response before the deadline", async (action) => {
    const fetchMock = vi.fn(async (_url, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(init.signal!.aborted).toBe(false);
      return Response.json({ roomId: "room" });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = new PartyApi();
    const response = action === "create"
      ? api.createRoom("Listener", { track: null, paused: true, positionSeconds: 0, effectiveAtMs: Date.now() })
      : api.joinRoom("ABC123", "Listener");
    await expect(response).resolves.toMatchObject({ roomId: "room" });
  });

  it("treats rejected participant credentials as a terminal session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "Participant is no longer active" },
          { status: 401 },
        ),
      ),
    );

    await expect(
      new PartyApi().createConnectionTicket(
        "room",
        "participant",
        "stale-token",
        "Listener",
      ),
    ).rejects.toBeInstanceOf(PartyExpiredError);
  });

  it("keeps temporary server failures retryable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "Temporary failure" }, { status: 503 }),
      ),
    );

    await expect(
      new PartyApi().createConnectionTicket(
        "room",
        "participant",
        "token",
        "Listener",
      ),
    ).rejects.toBeInstanceOf(PartyApiError);
  });

  it("bounds connection-ticket and leave requests with abort signals", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ ticket: "ticket", expiresAtMs: Date.now() + 30_000 }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new PartyApi();

    await api.createConnectionTicket("room", "participant", "token", "Listener");
    await api.leaveRoom("room", "participant", "token");

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
