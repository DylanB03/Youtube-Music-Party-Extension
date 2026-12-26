import {
  type JoinRoomResponse,
  type ParticipantState,
  type PartyPlaybackState,
  type PartyRoomState,
  type ServerMessage,
  defaultPermissions,
  normalizeRoomPermissions,
  sanitizeTrack,
} from "@ytm-party/shared";
import {
  addParticipant,
  markParticipantDisconnected,
  prunePreparationParticipant,
  removeInactiveParticipants,
  removeParticipant,
  releasePreparedPlayback,
  transferHost,
  upsertConnectedParticipant,
} from "./domain/room-state";
import {
  normalizeDisplayName,
  readRoomLimits,
} from "./domain/room-limits";
import {
  roomShouldExpire,
  type RoomLifecycle,
} from "./domain/room-lifecycle";
import {
  consumeConnectionTicket,
  createRoomAuth,
  issueConnectionTicket,
  removeOrphanedParticipantTokens,
  removeParticipantAuth,
} from "./domain/room-auth";
import { RoomConnections } from "./domain/room-connections";
import { processRoomMessage } from "./domain/room-message-processor";
import { hostTransferAtMs, nextPresenceAlarmAtMs } from "./domain/room-presence";
import { jsonResponse } from "./lib/http";
import { generateId, generateToken, timingSafeEqual } from "./lib/ids";
import { readPositiveInteger } from "./lib/config";
import type { Env, RoomAuth } from "./types";

const DEFAULT_HOST_RECONNECT_GRACE_MS = 5_000;
const PARTICIPANT_RETENTION_MS = 5 * 60_000;
const CONNECTION_TICKET_TTL_MS = 30_000;
const DEFAULT_ROOM_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_ROOM_IDLE_TTL_MS = 60 * 60 * 1_000;
const DEFAULT_ROOM_EMPTY_TTL_MS = 30 * 60 * 1_000;
const MAX_INITIAL_OBSERVATION_AGE_MS = 2_000;
const PROTOCOL_VERSION = 2;

export class PartyRoom {
  private readonly connections: RoomConnections;
  private roomState: PartyRoomState | null = null;
  private roomAuth: RoomAuth | null = null;
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private lastScheduledAlarmAtMs: number | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    this.connections = new RoomConnections(state);
    // Handle lightweight keepalive pings at Cloudflare's edge without waking
    // the hibernated Durable Object or consuming duration/write quotas.
    try {
      if (
        typeof state.setWebSocketAutoResponse === "function" &&
        typeof WebSocketRequestResponsePair === "function"
      ) {
        state.setWebSocketAutoResponse(
          new WebSocketRequestResponsePair("ping", "pong"),
        );
      }
    } catch {
      // Ignored in non-workerd unit test harnesses.
    }
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/meta") {
      return this.meta();
    }
    if (request.method === "POST" && url.pathname === "/initialize") {
      return this.initialize(request);
    }
    if (request.method === "POST" && url.pathname === "/join") {
      return this.join(request);
    }
    if (request.method === "POST" && url.pathname === "/ticket") {
      return this.createConnectionTicket(request);
    }
    if (request.method === "POST" && url.pathname === "/leave") {
      return this.leave(request);
    }
    if (url.pathname.endsWith("/connect")) {
      return this.connect(request);
    }

    return jsonResponse({ error: "Not found" }, { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.ensureLoaded();
    this.lastScheduledAlarmAtMs = null;
    if (!this.roomState) return;
    const nowMs = Date.now();
    if (
      roomShouldExpire(
        this.roomState,
        this.connections.size > 0,
        nowMs,
        this.getLifecycle(),
      )
    ) {
      await this.expireRoom();
      return;
    }

    const connectedIds = this.connections.participantIds();
    const playbackStarted = releasePreparedPlayback(this.roomState, nowMs);
    const hostDeadline = hostTransferAtMs(
      this.roomState,
      connectedIds,
      this.getHostReconnectGraceMs(),
    );
    const hostChanged =
      hostDeadline !== undefined && nowMs >= hostDeadline
        ? transferHost(this.roomState, connectedIds)
        : false;
    const participantsRemoved = removeInactiveParticipants(
      this.roomState,
      connectedIds,
      nowMs,
      PARTICIPANT_RETENTION_MS,
    );
    if (participantsRemoved) this.removeOrphanedParticipantTokens();
    if (playbackStarted || hostChanged || participantsRemoved) {
      await this.commitAndBroadcast();
    }
    await this.scheduleNextPresenceAlarm();
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadPromise) {
      const runLoad = async () => {
        if (this.loaded) return;
        this.roomState =
          (await this.state.storage.get<PartyRoomState>("roomState")) ?? null;
        this.roomAuth =
          (await this.state.storage.get<RoomAuth>("roomAuth")) ?? null;
        if (this.roomState) {
          this.roomState.permissions = normalizeRoomPermissions(
            this.roomState.permissions,
          );
          if (!this.roomState.protocolVersion) {
            this.roomState.protocolVersion = PROTOCOL_VERSION;
          }
        }
        if (this.roomAuth && !this.roomAuth.operationResults) {
          this.roomAuth.operationResults = {};
        }
        if (this.roomAuth && !this.roomAuth.connectionTickets) {
          this.roomAuth.connectionTickets = {};
        }
        this.loaded = true;
      };
      this.loadPromise =
        typeof this.state.blockConcurrencyWhile === "function"
          ? this.state.blockConcurrencyWhile(runLoad)
          : runLoad();
    }
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  private async meta(): Promise<Response> {
    if (!this.roomState) {
      return jsonResponse({ error: "Party not found" }, { status: 404 });
    }
    if (
      roomShouldExpire(
        this.roomState,
        this.connections.size > 0,
        Date.now(),
        this.getLifecycle(),
      )
    ) {
      await this.expireRoom();
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }
    return jsonResponse({
      roomId: this.roomState.roomId,
      inviteCode: this.roomState.inviteCode,
    });
  }

  private async initialize(request: Request): Promise<Response> {
    const body = await request.json<{
      roomId: string;
      inviteCode: string;
      participantId: string;
      participantToken: string;
      displayName: string;
      initialPlayback: PartyPlaybackState;
      nowMs: number;
      usesLegacyInviteKv?: boolean;
    }>();

    if (this.roomState) {
      if (this.roomState.roomId === body.roomId) {
        return jsonResponse({ ok: true, alreadyInitialized: true });
      }
      if (
        roomShouldExpire(
          this.roomState,
          this.connections.size > 0,
          body.nowMs,
          this.getLifecycle(),
        )
      ) {
        await this.expireRoom();
      } else {
        return jsonResponse(
          { error: "Invite code is already in use" },
          { status: 409 },
        );
      }
    }

    const host: ParticipantState = {
      participantId: body.participantId,
      displayName: body.displayName,
      role: "host",
      syncStatus: "in_sync",
      connected: true,
      connectedAtMs: body.nowMs,
      lastSeenAtMs: body.nowMs,
    };

    const observationAgeMs = Math.max(
      0,
      Math.min(
        MAX_INITIAL_OBSERVATION_AGE_MS,
        body.nowMs - body.initialPlayback.effectiveAtMs,
      ),
    );
    const sanitizedTrack = body.initialPlayback.track
      ? sanitizeTrack(body.initialPlayback.track)
      : null;

    this.roomState = {
      roomId: body.roomId,
      revision: 1,
      protocolVersion: PROTOCOL_VERSION,
      hostParticipantId: body.participantId,
      inviteCode: body.inviteCode,
      permissions: defaultPermissions(),
      playback: {
        track: sanitizedTrack,
        paused: body.initialPlayback.paused,
        positionSeconds: Math.max(
          0,
          body.initialPlayback.positionSeconds +
            (body.initialPlayback.paused ? 0 : observationAgeMs / 1_000),
        ),
        effectiveAtMs: body.nowMs,
        ...(sanitizedTrack ? { playbackId: generateId("playback") } : {}),
      },
      queue: [],
      participants: [host],
      createdAtMs: body.nowMs,
      lastActivityAtMs: body.nowMs,
      expiresAtMs: body.nowMs + this.getLifecycle().maxAgeMs,
    };
    this.roomAuth = createRoomAuth(body.participantId, body.participantToken);
    if (body.usesLegacyInviteKv) {
      this.roomAuth.usesLegacyInviteKv = true;
    }

    await this.persist();
    await this.scheduleNextPresenceAlarm();
    return jsonResponse({ ok: true });
  }

  private async join(request: Request): Promise<Response> {
    if (!this.roomState || !this.roomAuth) {
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }
    const body = await request.json<{
      inviteCode: string;
      displayName: string;
      nowMs: number;
    }>();
    if (
      roomShouldExpire(
        this.roomState,
        this.connections.size > 0,
        body.nowMs,
        this.getLifecycle(),
      )
    ) {
      await this.expireRoom();
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }

    const limits = readRoomLimits(this.env);
    if (this.roomState.participants.length >= limits.maxParticipants) {
      // Reclaim inactive disconnected guests before rejecting a fresh joiner.
      const reclaimed = removeInactiveParticipants(
        this.roomState,
        this.connections.participantIds(),
        body.nowMs,
        PARTICIPANT_RETENTION_MS,
      );
      if (reclaimed) this.removeOrphanedParticipantTokens();
    }
    if (this.roomState.participants.length >= limits.maxParticipants) {
      return jsonResponse({ error: "Party is full" }, { status: 409 });
    }
    if (body.inviteCode !== this.roomState.inviteCode) {
      return jsonResponse(
        { error: "Invite code does not match room" },
        { status: 403 },
      );
    }
    const displayName = normalizeDisplayName(
      body.displayName,
      "Guest",
      limits.maxDisplayNameLength,
    );
    if (!displayName) {
      return jsonResponse({ error: "Display name is invalid" }, { status: 400 });
    }

    const participantId = generateId("participant");
    const participantToken = generateToken();
    this.roomAuth.participantTokens[participantId] = participantToken;
    addParticipant(this.roomState, {
      participantId,
      displayName,
      role: "guest",
      syncStatus: "ready_to_join",
      connected: false,
      connectedAtMs: body.nowMs,
      lastSeenAtMs: body.nowMs,
    });
    this.roomState.lastActivityAtMs = body.nowMs;
    await this.persist();
    await this.scheduleNextPresenceAlarm();

    const response: JoinRoomResponse = {
      roomId: this.roomState.roomId,
      inviteCode: this.roomState.inviteCode ?? body.inviteCode,
      participantId,
      participantToken,
    };
    return jsonResponse(response, { status: 201 });
  }

  private async createConnectionTicket(request: Request): Promise<Response> {
    if (!this.roomState || !this.roomAuth) {
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }

    const body = await request.json<{
      roomId?: string;
      participantId: string;
      participantToken: string;
      nowMs: number;
    }>();
    if (body.roomId && body.roomId !== this.roomState.roomId) {
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }
    const storedToken = this.roomAuth.participantTokens[body.participantId];
    if (!storedToken || !timingSafeEqual(storedToken, body.participantToken)) {
      return jsonResponse({ error: "Invalid participant token" }, { status: 401 });
    }
    const participant = this.roomState.participants.find(
      (candidate) => candidate.participantId === body.participantId,
    );
    if (!participant) {
      return jsonResponse(
        { error: "Participant is no longer active" },
        { status: 401 },
      );
    }

    const response = issueConnectionTicket(
      this.roomAuth,
      participant,
      body.nowMs,
      CONNECTION_TICKET_TTL_MS,
    );
    await this.persist();

    return jsonResponse(response, { status: 201 });
  }

  private async leave(request: Request): Promise<Response> {
    if (!this.roomState || !this.roomAuth) {
      return jsonResponse({ ok: true, alreadyExpired: true });
    }

    const body = await request.json<{
      roomId?: string;
      participantId: string;
      participantToken: string;
      nowMs: number;
    }>();
    if (body.roomId && body.roomId !== this.roomState.roomId) {
      return jsonResponse({ ok: true, alreadyExpired: true });
    }
    const storedToken = this.roomAuth.participantTokens[body.participantId];
    if (!storedToken || !timingSafeEqual(storedToken, body.participantToken)) {
      return jsonResponse({ error: "Invalid participant token" }, { status: 401 });
    }

    const connectedParticipantIds = this.connections.participantIds();
    connectedParticipantIds.delete(body.participantId);
    const removed = removeParticipant(
      this.roomState,
      body.participantId,
      connectedParticipantIds,
      body.nowMs,
    );
    prunePreparationParticipant(this.roomState, body.participantId, body.nowMs);
    removeParticipantAuth(this.roomAuth, body.participantId);
    this.connections.closeParticipant(body.participantId, 1000, "Participant left");

    if (!removed) {
      await this.persist();
      return jsonResponse({ ok: true, alreadyLeft: true });
    }

    if (this.roomState.participants.length === 0) {
      await this.expireRoom();
      return jsonResponse({ ok: true });
    }

    this.roomState.lastActivityAtMs = body.nowMs;
    await this.commitAndBroadcast();
    await this.scheduleNextPresenceAlarm();
    return jsonResponse({ ok: true });
  }

  private async connect(request: Request): Promise<Response> {
    if (!this.roomState || !this.roomAuth) {
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Expected WebSocket upgrade" }, { status: 426 });
    }

    const url = new URL(request.url);
    const pathRoomId = url.pathname.match(/^\/rooms\/([^/]+)\/connect$/)?.[1];
    if (pathRoomId && pathRoomId !== this.roomState.roomId) {
      return jsonResponse({ error: "Party has expired" }, { status: 410 });
    }

    const { ticket, negotiatedProtocol } = extractWebSocketTicket(request, url);
    const nowMs = Date.now();
    const ticketDetails = consumeConnectionTicket(this.roomAuth, ticket, nowMs);
    if (!ticketDetails) {
      return jsonResponse(
        { error: "Invalid or expired connection ticket" },
        { status: 401 },
      );
    }

    const { participantId, displayName } = ticketDetails;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.connections.accept(server, {
      participantId,
      displayName,
      messageWindowStartedAtMs: nowMs,
      messageCount: 0,
    });
    this.roomState.lastActivityAtMs = nowMs;
    upsertConnectedParticipant(this.roomState, participantId, displayName, nowMs);
    // Single storage write + single broadcast (which includes the newly accepted socket).
    await this.persist();
    await this.scheduleNextPresenceAlarm();
    this.broadcastSnapshot();

    const headers = negotiatedProtocol
      ? { "Sec-WebSocket-Protocol": negotiatedProtocol }
      : undefined;
    return new Response(null, {
      status: 101,
      headers,
      webSocket: client,
    });
  }

  async webSocketMessage(
    socket: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    await this.ensureLoaded();
    await this.handleMessage(socket, message);
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    try {
      socket.close(1000, "Connection closed");
    } catch {
      // Socket already closed; still run room presence cleanup.
    }
    await this.ensureLoaded();
    await this.disconnect(socket);
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.ensureLoaded();
    await this.disconnect(socket);
  }

  private async handleMessage(
    socket: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    const session = this.connections.meta(socket);
    const room = this.roomState;
    const auth = this.roomAuth;
    if (!session || !room || !auth) return;

    const outcome = await processRoomMessage({
      socket,
      raw,
      session,
      room,
      auth,
      limits: readRoomLimits(this.env),
      send: (message) => this.send(socket, message),
      persist: () => this.persist(),
      broadcast: () => this.broadcastSnapshot(),
      connectedParticipantIds: () => this.connections.participantIds(),
      closeParticipant: (participantId, code, reason) =>
        this.connections.closeParticipant(participantId, code, reason),
      onRoomEmpty: () => this.expireRoom(),
      now: Date.now,
    });
    if (outcome.roomEmpty) return;

    this.connections.rememberMeta(socket, session);
    if (outcome.shouldScheduleAlarm) {
      await this.scheduleNextPresenceAlarm();
    }
  }

  private async disconnect(socket: WebSocket): Promise<void> {
    const session = this.connections.meta(socket);
    if (!session || !this.roomState) return;
    if (
      !this.roomState.participants.some(
        (participant) => participant.participantId === session.participantId,
      )
    ) {
      return;
    }

    if (this.connections.hasOtherParticipantSocket(session.participantId, socket)) {
      return;
    }

    const nowMs = Date.now();
    markParticipantDisconnected(this.roomState, session.participantId, nowMs);
    const pruned = prunePreparationParticipant(
      this.roomState,
      session.participantId,
      nowMs,
    );
    if (this.connections.connectionCountExcluding(socket) === 0) {
      this.roomState.lastActivityAtMs = nowMs;
    }
    // Only bump room revision if the disconnect released a prepared track;
    // normal guest disconnects must not cause stale_revision on host mutations.
    if (pruned.started) {
      await this.commitAndBroadcast();
    } else {
      await this.persist();
      this.broadcastSnapshot();
    }
    await this.scheduleNextPresenceAlarm();
  }

  private async commitAndBroadcast(): Promise<void> {
    if (!this.roomState) return;
    this.roomState.revision += 1;
    await this.persist();
    this.broadcastSnapshot();
  }

  private async persist(): Promise<void> {
    const entries: Record<string, PartyRoomState | RoomAuth> = {};
    if (this.roomState) entries.roomState = this.roomState;
    if (this.roomAuth) entries.roomAuth = this.roomAuth;
    await this.state.storage.put(entries);
  }

  private removeOrphanedParticipantTokens(): void {
    if (!this.roomState || !this.roomAuth) return;
    const activeParticipantIds = new Set(
      this.roomState.participants.map((participant) => participant.participantId),
    );
    removeOrphanedParticipantTokens(this.roomAuth, activeParticipantIds);
  }

  private async scheduleNextPresenceAlarm(): Promise<void> {
    if (!this.roomState) return;
    const alarmAtMs = nextPresenceAlarmAtMs(
      this.roomState,
      this.connections.participantIds(),
      this.connections.size,
      PARTICIPANT_RETENTION_MS,
      this.getLifecycle(),
      this.getHostReconnectGraceMs(),
    );
    if (this.lastScheduledAlarmAtMs === alarmAtMs) return;
    this.lastScheduledAlarmAtMs = alarmAtMs;
    await this.state.storage.setAlarm(alarmAtMs);
  }

  private getHostReconnectGraceMs(): number {
    return readPositiveInteger(
      this.env.HOST_RECONNECT_GRACE_MS,
      DEFAULT_HOST_RECONNECT_GRACE_MS,
    );
  }

  private getLifecycle(): RoomLifecycle {
    return {
      maxAgeMs: readPositiveInteger(
        this.env.ROOM_MAX_AGE_MS,
        DEFAULT_ROOM_MAX_AGE_MS,
      ),
      idleTtlMs: readPositiveInteger(
        this.env.ROOM_IDLE_TTL_MS,
        DEFAULT_ROOM_IDLE_TTL_MS,
      ),
      emptyTtlMs: readPositiveInteger(
        this.env.ROOM_EMPTY_TTL_MS,
        DEFAULT_ROOM_EMPTY_TTL_MS,
      ),
    };
  }

  private async expireRoom(): Promise<void> {
    const inviteCode = this.roomState?.inviteCode;
    const usesLegacyKv = Boolean(this.roomAuth?.usesLegacyInviteKv);
    this.roomState = null;
    this.roomAuth = null;
    this.lastScheduledAlarmAtMs = null;
    this.connections.closeAll(1001, "Party expired");
    const cleanupTasks: Promise<unknown>[] = [this.state.storage.deleteAll()];
    if (usesLegacyKv && inviteCode && this.env.INVITES) {
      cleanupTasks.push(this.env.INVITES.delete(inviteCode));
    }
    await Promise.all(cleanupTasks);
  }

  private broadcastSnapshot(): void {
    if (!this.roomState) return;
    const message: ServerMessage = { type: "room.snapshot", state: this.roomState };
    this.connections.broadcast(message);
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    this.connections.send(socket, message);
  }
}

function extractWebSocketTicket(
  request: Request,
  url: URL,
): { ticket: string; negotiatedProtocol?: string } {
  const protocolHeader = request.headers.get("Sec-WebSocket-Protocol");
  if (protocolHeader) {
    const tokens = protocolHeader
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const ticketToken = tokens.find((token) => token.startsWith("ticket."));
    const negotiatedProtocol = tokens.includes("togethertune.v2")
      ? "togethertune.v2"
      : undefined;
    if (ticketToken) {
      return {
        ticket: ticketToken.slice("ticket.".length),
        negotiatedProtocol,
      };
    }
  }
  return { ticket: url.searchParams.get("ticket") ?? "" };
}
