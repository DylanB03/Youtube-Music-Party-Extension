import {
  type CreateRoomRequest,
  type CreateRoomResponse,
  type ConnectionTicketResponse,
  type JoinRoomRequest,
  type JoinRoomResponse,
  type ResolveCodeResponse,
  emptyPlayback,
  isPartyPlaybackState,
} from "@ytm-party/shared";
import {
  assertAllowedOrigin,
  errorResponse,
  jsonResponse,
  parseJson,
} from "./lib/http";
import {
  expiredInvitePage,
  inviteLandingPage,
} from "./lib/invite-page";
import {
  generateId,
  generateInviteCode,
  generateRoomId,
  generateToken,
  inviteDurableObjectName,
  isValidInviteCode,
  parseRoomId,
  verifyRoomIdSignature,
} from "./lib/ids";
import { enforceRateLimit } from "./lib/rate-limit";
import {
  normalizeDisplayName,
  readRoomLimits,
} from "./domain/room-limits";
import type { Env } from "./types";

const MAX_INVITE_GENERATION_ATTEMPTS = 5;

export const apiWorker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      const handled = errorResponse(error);
      if (handled) return handled;
      const url = new URL(request.url);
      console.error(
        JSON.stringify({
          message: "Unhandled API error",
          method: request.method,
          path: url.pathname,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ error: "Internal error" }, { status: 500 });
    }
  },
};

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse({ ok: true });
  }

  const joinPageMatch = url.pathname.match(/^\/join\/([^/]+)$/);
  if (request.method === "GET" && joinPageMatch?.[1]) {
    const limited = await enforceRateLimit(request, env, {
      scope: "join-page",
    });
    if (limited) return limited;
    const inviteCode = decodeURIComponent(joinPageMatch[1]).toUpperCase();
    if (!isValidInviteCode(inviteCode)) return expiredInvitePage();
    const active = await resolveRoomByInviteCode(inviteCode, env);
    if (!active) return expiredInvitePage();
    return inviteLandingPage(inviteCode);
  }

  if (request.method === "POST" && url.pathname === "/rooms") {
    assertAllowedOrigin(request);
    const limited = await enforceRateLimit(request, env, {
      scope: "create-room",
    });
    if (limited) return limited;
    return createRoom(request, env);
  }

  if (request.method === "POST" && url.pathname === "/rooms/join") {
    assertAllowedOrigin(request);
    const limited = await enforceRateLimit(request, env, {
      scope: "join-room",
    });
    if (limited) return limited;
    return joinRoom(request, env);
  }

  const resolveMatch = url.pathname.match(/^\/rooms\/resolve\/([^/]+)$/);
  if (request.method === "GET" && resolveMatch?.[1]) {
    const limited = await enforceRateLimit(request, env, {
      scope: "resolve-room",
    });
    if (limited) return limited;
    return resolveInviteCode(decodeURIComponent(resolveMatch[1]), env);
  }

  const ticketMatch = url.pathname.match(/^\/rooms\/([^/]+)\/tickets$/);
  if (request.method === "POST" && ticketMatch?.[1]) {
    assertAllowedOrigin(request);
    const limited = await enforceRateLimit(request, env, {
      scope: "connection-ticket",
    });
    if (limited) return limited;
    return createConnectionTicket(request, env, decodeURIComponent(ticketMatch[1]));
  }

  const leaveMatch = url.pathname.match(/^\/rooms\/([^/]+)\/leave$/);
  if (request.method === "POST" && leaveMatch?.[1]) {
    assertAllowedOrigin(request);
    const limited = await enforceRateLimit(request, env, {
      scope: "leave-room",
    });
    if (limited) return limited;
    return leaveRoom(request, env, decodeURIComponent(leaveMatch[1]));
  }

  const connectMatch = url.pathname.match(/^\/rooms\/([^/]+)\/connect$/);
  if (connectMatch?.[1]) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Expected WebSocket upgrade" }, { status: 426 });
    }
    const limited = await enforceRateLimit(request, env, {
      scope: "connect-room",
    });
    if (limited) return limited;
    const roomId = decodeURIComponent(connectMatch[1]);
    const stub = await resolveRoomStubForRoomId(roomId, env);
    if (!stub) return jsonResponse({ error: "Party not found" }, { status: 404 });
    return stub.fetch(request);
  }

  return jsonResponse({ error: "Not found" }, { status: 404 });
}

async function createRoom(request: Request, env: Env): Promise<Response> {
  const body = await parseJson<CreateRoomRequest>(request);
  if (body.initialPlayback != null && !isPartyPlaybackState(body.initialPlayback)) {
    return jsonResponse({ error: "Initial playback is invalid" }, { status: 400 });
  }
  const limits = readRoomLimits(env);
  const displayName = normalizeDisplayName(
    body.displayName,
    "Host",
    limits.maxDisplayNameLength,
  );
  if (!displayName) {
    return jsonResponse({ error: "Display name is invalid" }, { status: 400 });
  }

  const participantId = generateId("participant");
  const participantToken = generateToken();
  const nowMs = Date.now();

  for (let attempt = 0; attempt < MAX_INVITE_GENERATION_ATTEMPTS; attempt += 1) {
    const inviteCode = generateInviteCode();
    const roomId = await generateRoomId(inviteCode, env.ROOM_TOKEN_SECRET);
    const id = env.PARTY_ROOMS.idFromName(inviteDurableObjectName(inviteCode));
    const room = env.PARTY_ROOMS.get(id);

    const initialized = await room.fetch("https://party-room.local/initialize", {
      method: "POST",
      body: JSON.stringify({
        roomId,
        inviteCode,
        participantId,
        participantToken,
        displayName,
        initialPlayback: body.initialPlayback ?? emptyPlayback(nowMs),
        nowMs,
      }),
    });
    if (initialized.status === 409) continue;
    if (!initialized.ok) return initialized;

    const origin = new URL(request.url).origin;
    const response: CreateRoomResponse = {
      roomId,
      inviteCode,
      inviteUrl: `${origin}/join/${inviteCode}`,
      participantId,
      participantToken,
    };
    return jsonResponse(response, { status: 201 });
  }

  return jsonResponse(
    { error: "Could not allocate a unique invite code. Please try again." },
    { status: 503 },
  );
}

async function joinRoom(request: Request, env: Env): Promise<Response> {
  const body = await parseJson<JoinRoomRequest>(request);
  const inviteCode =
    typeof body.inviteCode === "string"
      ? body.inviteCode.trim().toUpperCase()
      : "";
  if (!inviteCode || !isValidInviteCode(inviteCode)) {
    return jsonResponse({ error: "Missing or invalid invite code" }, { status: 400 });
  }

  const doId = env.PARTY_ROOMS.idFromName(inviteDurableObjectName(inviteCode));
  const primaryRoom = env.PARTY_ROOMS.get(doId);
  const joinPayload = JSON.stringify({
    inviteCode,
    displayName: body.displayName || "Guest",
    nowMs: Date.now(),
  });
  let joinResponse = await primaryRoom.fetch("https://party-room.local/join", {
    method: "POST",
    body: joinPayload,
  });

  if (joinResponse.status === 410 && env.INVITES) {
    // Seamless read-only fallback for rooms created by older deployments using KV.
    const legacyRoomId = await env.INVITES.get(inviteCode);
    if (legacyRoomId) {
      const legacyRoom = env.PARTY_ROOMS.get(env.PARTY_ROOMS.idFromName(legacyRoomId));
      joinResponse = await legacyRoom.fetch("https://party-room.local/join", {
        method: "POST",
        body: joinPayload,
      });
      if (joinResponse.status === 410) {
        await env.INVITES.delete(inviteCode);
      }
    }
  }

  if (joinResponse.status === 410) {
    return jsonResponse({ error: "Invite code not found" }, { status: 404 });
  }
  if (!joinResponse.ok) return joinResponse;

  const response = (await joinResponse.json()) as JoinRoomResponse;
  return jsonResponse(response, { status: 201 });
}

async function resolveInviteCode(
  rawCode: string,
  env: Env,
): Promise<Response> {
  const inviteCode = rawCode.trim().toUpperCase();
  if (!inviteCode || !isValidInviteCode(inviteCode)) {
    return jsonResponse({ error: "Missing invite code" }, { status: 400 });
  }

  const resolved = await resolveRoomByInviteCode(inviteCode, env);
  if (!resolved) {
    return jsonResponse({ error: "Invite code not found" }, { status: 404 });
  }

  const response: ResolveCodeResponse = { roomId: resolved.roomId, inviteCode };
  return jsonResponse(response);
}

async function createConnectionTicket(
  request: Request,
  env: Env,
  roomId: string,
): Promise<Response> {
  const authorization = request.headers.get("Authorization");
  const participantToken = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const body = await parseJson<{
    participantId: string;
    displayName?: string;
  }>(request);
  if (!participantToken || !body.participantId) {
    return jsonResponse(
      { error: "Missing participant credentials" },
      { status: 401 },
    );
  }

  const room = await resolveRoomStubForRoomId(roomId, env);
  if (!room) {
    return jsonResponse({ error: "Party has expired" }, { status: 410 });
  }
  const ticketResponse = await room.fetch("https://party-room.local/ticket", {
    method: "POST",
    body: JSON.stringify({
      roomId,
      participantId: body.participantId,
      participantToken,
      nowMs: Date.now(),
    }),
  });
  if (!ticketResponse.ok) return ticketResponse;

  const response = (await ticketResponse.json()) as ConnectionTicketResponse;
  return jsonResponse(response, { status: 201 });
}

async function leaveRoom(
  request: Request,
  env: Env,
  roomId: string,
): Promise<Response> {
  const authorization = request.headers.get("Authorization");
  const participantToken = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const body = await parseJson<{
    participantId: string;
  }>(request);
  if (!participantToken || !body.participantId) {
    return jsonResponse(
      { error: "Missing participant credentials" },
      { status: 401 },
    );
  }

  const room = await resolveRoomStubForRoomId(roomId, env);
  if (!room) {
    return jsonResponse({ ok: true, alreadyExpired: true });
  }
  return room.fetch("https://party-room.local/leave", {
    method: "POST",
    body: JSON.stringify({
      roomId,
      participantId: body.participantId,
      participantToken,
      nowMs: Date.now(),
    }),
  });
}

async function resolveRoomStubForRoomId(roomId: string, env: Env) {
  const parsed = parseRoomId(roomId);
  if (!parsed) return null;
  if (!(await verifyRoomIdSignature(parsed, env.ROOM_TOKEN_SECRET))) {
    return null;
  }
  const doName =
    parsed.kind === "v2" ? inviteDurableObjectName(parsed.inviteCode) : roomId;
  return env.PARTY_ROOMS.get(env.PARTY_ROOMS.idFromName(doName));
}

async function resolveRoomByInviteCode(
  inviteCode: string,
  env: Env,
): Promise<{ roomId: string } | null> {
  const primary = env.PARTY_ROOMS.get(
    env.PARTY_ROOMS.idFromName(inviteDurableObjectName(inviteCode)),
  );
  const metaResponse = await primary.fetch("https://party-room.local/meta");
  if (metaResponse.ok) {
    const meta = (await metaResponse.json()) as { roomId?: string };
    if (meta.roomId) return { roomId: meta.roomId };
  }
  if (env.INVITES) {
    const legacyRoomId = await env.INVITES.get(inviteCode);
    if (legacyRoomId) return { roomId: legacyRoomId };
  }
  return null;
}
