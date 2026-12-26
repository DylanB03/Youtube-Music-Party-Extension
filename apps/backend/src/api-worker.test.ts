import { describe, expect, it, vi } from "vitest";
import { emptyPlayback } from "@ytm-party/shared";
import { apiWorker } from "./api-worker";
import type { Env } from "./types";

function harness() {
  const roomFetch = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const inviteGet = vi.fn(async () => null as string | null);
  const invitePut = vi.fn(async () => undefined);
  const limiter = { limit: vi.fn(async () => ({ success: true })) };
  const env = {
    CREATE_ROOM_RATE_LIMITER: limiter,
    JOIN_ROOM_RATE_LIMITER: limiter,
    API_RATE_LIMITER: limiter,
    INVITES: { get: inviteGet, put: invitePut },
    PARTY_ROOMS: { idFromName: vi.fn((name: string) => name), get: () => ({ fetch: roomFetch }) },
  } as unknown as Env;
  const post = (path: string, body: unknown, headers?: HeadersInit) =>
    apiWorker.fetch(
      new Request(`https://party.example${path}`, {
        method: "POST",
        headers,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      env,
    );
  return { env, post, roomFetch, inviteGet, invitePut, limiter };
}

describe("API request validation and free-tier zero-KV routing", () => {
  it.each([null, [], 42, "invalid"].map((body) => ({ body })))(
    "rejects non-object JSON $body without creating a room",
    async ({ body }) => {
      const { post, roomFetch, invitePut } = harness();
      expect((await post("/rooms", body)).status).toBe(400);
      expect(roomFetch).not.toHaveBeenCalled();
      expect(invitePut).not.toHaveBeenCalled();
    },
  );

  it.each([{}, { ...emptyPlayback(0), track: { videoId: 123 } }])(
    "rejects malformed initial playback %j before persisting it",
    async (initialPlayback) => {
      const { post, roomFetch, invitePut } = harness();
      expect((await post("/rooms", { initialPlayback })).status).toBe(400);
      expect(roomFetch).not.toHaveBeenCalled();
      expect(invitePut).not.toHaveBeenCalled();
    },
  );

  it("rejects oversized JSON request bodies", async () => {
    const { post, roomFetch } = harness();
    const oversized = JSON.stringify({ displayName: "x".repeat(70_000) });
    expect((await post("/rooms", oversized)).status).toBe(413);
    expect(roomFetch).not.toHaveBeenCalled();
  });

  it("blocks cross-origin browser CSRF POST requests while allowing extension origins", async () => {
    const { post, roomFetch } = harness();
    expect(
      (await post("/rooms", { displayName: "Host" }, { Origin: "https://evil.example" })).status,
    ).toBe(403);
    expect(roomFetch).not.toHaveBeenCalled();

    expect(
      (
        await post(
          "/rooms",
          { displayName: "Host" },
          { Origin: "chrome-extension://abcdefghijklmnop" },
        )
      ).status,
    ).toBe(201);
  });

  it("rejects non-string or invalid invite codes before touching a Durable Object", async () => {
    const { post, roomFetch, inviteGet } = harness();
    expect((await post("/rooms/join", { inviteCode: 123 })).status).toBe(400);
    expect((await post("/rooms/join", { inviteCode: "../bad" })).status).toBe(400);
    expect(roomFetch).not.toHaveBeenCalled();
    expect(inviteGet).not.toHaveBeenCalled();
  });

  it("creates rooms directly in invite-addressed Durable Objects without writing to KV", async () => {
    const { post, invitePut } = harness();
    const first = await post("/rooms", { initialPlayback: emptyPlayback(0) });
    const second = await post("/rooms", {});
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(invitePut).not.toHaveBeenCalled();
    const body = (await first.json()) as { roomId: string; inviteCode: string };
    expect(body.roomId).toMatch(new RegExp(`^rm_${body.inviteCode}_[0-9a-f]{16}$`));
  });

  it("retries invite allocation atomically when a generated invite code collides (409)", async () => {
    const { post, roomFetch } = harness();
    roomFetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "collision" }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const response = await post("/rooms", { displayName: "Host" });
    expect(response.status).toBe(201);
    expect(roomFetch).toHaveBeenCalledTimes(2);
  });

  it("propagates backend errors when room initialization fails", async () => {
    const { post, roomFetch, invitePut } = harness();
    roomFetch.mockResolvedValue(new Response("Unavailable", { status: 503 }));
    expect((await post("/rooms", { initialPlayback: emptyPlayback(0) })).status).toBe(503);
    expect(invitePut).not.toHaveBeenCalled();
  });

  it("rejects non-WebSocket /connect and bogus roomIds before waking any Durable Object", async () => {
    const { env, roomFetch } = harness();
    const nonWs = await apiWorker.fetch(
      new Request("https://party.example/rooms/arbitrary-garbage/connect"),
      env,
    );
    expect(nonWs.status).toBe(426);
    expect(roomFetch).not.toHaveBeenCalled();

    const invalidRoom = await apiWorker.fetch(
      new Request("https://party.example/rooms/arbitrary-garbage/connect", {
        headers: { Upgrade: "websocket" },
      }),
      env,
    );
    expect(invalidRoom.status).toBe(404);
    expect(roomFetch).not.toHaveBeenCalled();
  });

  it("rate-limits /join/:code landing pages", async () => {
    const { env, limiter } = harness();
    limiter.limit.mockResolvedValueOnce({ success: false });
    const response = await apiWorker.fetch(
      new Request("https://party.example/join/ABC123"),
      env,
    );
    expect(response.status).toBe(429);
  });
});
