import {
  type CreateRoomResponse,
  type ExtensionRequest,
  type JoinRoomResponse,
  type LocalPlaybackEvent,
  type LocalPlaybackState,
  type PartyPlaybackState,
  type PartyRoomState,
  type RoomPermissions,
  type SyncStatus,
  type TabSyncTarget,
  type Track,
} from "@ytm-party/shared";
import { apiUrl } from "./config";
import {
  localToPartyPlayback,
  playbackKey,
} from "./playback-policy";
import {
  isMidTrackSeek,
  isNearTrackEnd,
  looksLikeNaturalTrackAdvance,
} from "./youtube-music/playback-transition";
import type { PlaybackApplicationResult } from "./playback-application";
import { PartyMutationCoordinator } from "./party-mutation-coordinator";
import {
  PlaybackSynchronizer,
  type PlaybackSyncResult,
} from "./playback-synchronizer";
import type {
  ActiveSession,
  ConnectionState,
  MutationMessage,
  PartyConnection,
  SessionView,
  StoredSession,
} from "./session-types";

type StateListener = (view: SessionView) => void;
type PartyApiPort = {
  createRoom(
    displayName: string,
    initialPlayback: PartyPlaybackState,
  ): Promise<CreateRoomResponse>;
  joinRoom(inviteCode: string, displayName: string): Promise<JoinRoomResponse>;
  leaveRoom(
    roomId: string,
    participantId: string,
    participantToken: string,
  ): Promise<void>;
};
type SessionStoragePort = {
  load(): Promise<StoredSession | null>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
};
type TabGatewayPort = {
  getPlayback(tabId?: number): Promise<LocalPlaybackState>;
  applyPlayback(
    playback: PartyPlaybackState,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<PlaybackApplicationResult>;
  adjustPlaybackRate(
    playbackRate: number,
    durationMs: number,
    tabId?: number,
    signal?: AbortSignal,
  ): Promise<void>;
  setSyncTarget?(target: TabSyncTarget | null, tabId?: number): Promise<void>;
  getContextSong(tabId?: number): Promise<Track | null>;
  resolvePartyTabId(preferredTabId?: number): Promise<number | null>;
};
type ConnectionFactory = (credentials: StoredSession) => PartyConnection;
type PendingAutoAdvance = {
  key: string;
  revision: number;
  startedAtMs: number;
};

const AUTO_ADVANCE_EVENT_SUPPRESSION_MS = 15_000;
const EXTERNAL_NAV_DEFER_MS = 1_500;
const LOCAL_DRIFT_MONITOR_INTERVAL_MS = 1_000;
const LOCAL_DRIFT_CORRECTION_COOLDOWN_MS = 2_000;
const PLAYBACK_FAILURES_BEFORE_MANUAL_RECOVERY = 3;
const HOST_SELF_ECHO_WINDOW_MS = 3_000;

export class PartyController {
  private session: ActiveSession | null = null;
  private sessionGeneration = 0;
  private terminalError: string | undefined;
  private partyTabId: number | null = null;
  private lastAutoAdvanceKey: string | null = null;
  private pendingAutoAdvance: PendingAutoAdvance | null = null;
  private hostRequeueInFlight = false;
  private hostResumeInFlight = false;
  private lastHostSentTrackId: string | null = null;
  private lastHostSentPaused: boolean | null = null;
  private lastHostSentAtMs = 0;
  private externalNavTimer: ReturnType<typeof setTimeout> | null = null;
  private localDriftMonitorTimer: ReturnType<typeof setInterval> | null = null;
  private localDriftMonitorInFlight = false;
  private lastLocalDriftCorrectionAtMs = 0;
  private guestAdBreakActive = false;
  private playbackFailureKey: string | null = null;
  private playbackFailureCount = 0;
  private hostCanonicalMaxTrackId: string | null = null;
  private hostCanonicalMaxPositionSeconds = 0;
  private lastHostCanonicalPlayback: LocalPlaybackState | null = null;
  private lastHostLocalPlayback: LocalPlaybackState | null = null;
  private lastPlaybackReadyId: string | null = null;
  private readonly mutations = new PartyMutationCoordinator();
  private readonly playback: PlaybackSynchronizer;

  constructor(
    private readonly api: PartyApiPort,
    private readonly storage: SessionStoragePort,
    private readonly tabs: TabGatewayPort,
    private readonly createConnection: ConnectionFactory,
    private readonly onStateChanged: StateListener,
  ) {
    this.playback = new PlaybackSynchronizer(tabs);
  }

  async initialize(): Promise<void> {
    const generation = this.sessionGeneration;
    const saved = await this.storage.load();
    if (!saved) return;
    const currentAfterLoad = this.session as ActiveSession | null;
    if (currentAfterLoad || generation !== this.sessionGeneration) {
      if (currentAfterLoad?.roomId !== saved.roomId) {
        void this.api
          .leaveRoom(saved.roomId, saved.participantId, saved.participantToken)
          .catch(() => undefined);
      }
      return;
    }
    const tabId =
      saved.partyTabId != null
        ? await this.tabs.resolvePartyTabId(saved.partyTabId)
        : null;
    const currentAfterTab = this.session as ActiveSession | null;
    if (currentAfterTab || generation !== this.sessionGeneration) {
      if (currentAfterTab?.roomId !== saved.roomId) {
        void this.api
          .leaveRoom(saved.roomId, saved.participantId, saved.participantToken)
          .catch(() => undefined);
      }
      return;
    }
    this.partyTabId = tabId;
    await this.connect({
      ...saved,
      partyTabId: tabId,
      localSyncStatus: tabId === null ? "ready_to_join" : saved.localSyncStatus,
    });
  }

  retryReconnect(): void {
    this.session?.client.retryReconnectNow?.();
  }

  async createParty(displayName: string): Promise<SessionView> {
    const generation = ++this.sessionGeneration;
    this.terminalError = undefined;
    await this.leavePreviousSessionRemotely();
    if (generation !== this.sessionGeneration) return this.getView();
    const tabId = await this.tabs.resolvePartyTabId();
    if (generation !== this.sessionGeneration) return this.getView();
    this.partyTabId = tabId;
    const local = await this.tabs.getPlayback(this.partyTabId ?? undefined);
    if (generation !== this.sessionGeneration) return this.getView();
    const initialPlayback: PartyPlaybackState = {
      track: local.track,
      paused: local.paused,
      positionSeconds: local.positionSeconds,
      effectiveAtMs: Date.now(),
    };
    const created = await this.api.createRoom(displayName, initialPlayback);
    if (generation !== this.sessionGeneration) {
      void this.api
        .leaveRoom(created.roomId, created.participantId, created.participantToken)
        .catch(() => undefined);
      return this.getView();
    }
    await this.connect({
      roomId: created.roomId,
      participantId: created.participantId,
      participantToken: created.participantToken,
      displayName,
      localSyncStatus: "in_sync",
      partyTabId: this.partyTabId,
    });
    return this.getView();
  }

  async joinParty(inviteCode: string, displayName: string): Promise<SessionView> {
    const generation = ++this.sessionGeneration;
    this.terminalError = undefined;
    await this.leavePreviousSessionRemotely();
    if (generation !== this.sessionGeneration) return this.getView();
    const tabId = await this.tabs.resolvePartyTabId();
    if (generation !== this.sessionGeneration) return this.getView();
    this.partyTabId = tabId;
    const joined = await this.api.joinRoom(inviteCode, displayName);
    if (generation !== this.sessionGeneration) {
      void this.api
        .leaveRoom(joined.roomId, joined.participantId, joined.participantToken)
        .catch(() => undefined);
      return this.getView();
    }
    await this.connect({
      roomId: joined.roomId,
      participantId: joined.participantId,
      participantToken: joined.participantToken,
      displayName,
      localSyncStatus: "ready_to_join",
      partyTabId: this.partyTabId,
    });
    return this.getView();
  }

  async leaveParty(): Promise<SessionView> {
    this.sessionGeneration += 1;
    const session = this.session;
    const previousTabId = this.partyTabId;
    const remoteLeave = session
      ? this.api
          .leaveRoom(
            session.roomId,
            session.participantId,
            session.participantToken,
          )
          .catch(() => undefined)
      : null;

    const cancellation = this.resetPlaybackRuntimeState();
    this.session = null;
    session?.client.disconnect();
    this.terminalError = undefined;
    this.partyTabId = null;
    this.mutations.reset();
    if (previousTabId !== null) {
      void this.tabs.setSyncTarget?.(null, previousTabId);
    }
    this.publishState();
    await Promise.all([this.storage.clear(), cancellation]);
    void remoteLeave;
    return this.getView();
  }

  async bindCurrentTab(): Promise<SessionView> {
    const session = this.requireSession();
    const activeTabId = await this.tabs.resolvePartyTabId();
    if (this.session !== session) return this.getView();
    if (activeTabId === null) {
      throw new Error("Switch to a YouTube Music tab first.");
    }
    const previousTabId = this.partyTabId;
    if (previousTabId !== null && previousTabId !== activeTabId) {
      void this.tabs.setSyncTarget?.(null, previousTabId);
      await this.playback.reset();
    }
    if (this.session !== session) return this.getView();
    this.partyTabId = activeTabId;
    await this.storage.save({
      roomId: session.roomId,
      participantId: session.participantId,
      participantToken: session.participantToken,
      displayName: session.displayName,
      localSyncStatus: session.localSyncStatus,
      partyTabId: activeTabId,
    });
    this.pushTabSyncTarget(session);
    this.publishState();
    return this.getView();
  }

  async joinPlayback(): Promise<SessionView> {
    const session = this.requireSession();
    if (!(await this.bindPlaybackTab(session))) return this.getView();
    const result = await this.playback.apply(session, this.partyTabId ?? undefined);
    if (this.session !== session) return this.getView();
    this.reportPreparedPlaybackReady(session.state, result);
    if (result === "applied") {
      session.lastError = undefined;
      this.resetPlaybackFailures();
      if (session.state?.hostParticipantId === session.participantId) {
        this.clearAutoAdvanceAfterCanonicalApply(session.state, result);
      }
      await this.setLocalSyncStatus("in_sync");
    } else if (
      result === "autoplay_blocked" ||
      result === "out_of_sync" ||
      result === "deferred"
    ) {
      const message =
        result === "autoplay_blocked"
          ? "Chrome blocked automatic playback. Interact with YouTube Music, then click Rejoin playback."
          : result === "deferred"
            ? "YouTube Music is still buffering or playing an ad. Wait for the song to start, then try Rejoin playback."
            : "The party track loaded, but YouTube Music did not start it in sync. Start the song in YouTube Music, then try Rejoin playback.";
      session.lastError = message;
      await this.setLocalSyncStatus("out_of_sync");
      throw new Error(message);
    } else if (result === "track_unavailable") {
      const message = "YouTube Music could not load the party track. Try again.";
      session.lastError = message;
      await this.setLocalSyncStatus("track_unavailable");
      throw new Error(message);
    } else {
      await this.handlePlaybackResult(result);
    }
    return this.getView();
  }

  async resumePlayback(): Promise<SessionView> {
    const session = this.requireSession();
    if (session.state?.hostParticipantId !== session.participantId) {
      return this.joinPlayback();
    }
    if (!(await this.bindPlaybackTab(session))) return this.getView();
    if (!session.state?.queue.length) {
      session.lastError = "Add a song to the queue, then resume.";
      this.publishState();
      return this.getView();
    }

    this.cancelDeferredExternalNavigation();
    this.hostResumeInFlight = true;
    let appliedPlaybackKey: string | null = null;
    try {
      await this.skip();
      if (this.session !== session) return this.getView();
      const playback = await this.waitForCanonicalPlayback(session);
      if (this.session !== session) return this.getView();
      if (!playback?.track) {
        session.lastError = "Add a song to the queue, then resume.";
        this.publishState();
        return this.getView();
      }

      await this.setLocalSyncStatus("navigating");
      this.resetHostCanonicalTracking(playback.track.videoId);
      appliedPlaybackKey = playbackKey(playback);
      const result = await this.playback.apply(session, this.partyTabId ?? undefined);
      if (this.session !== session) return this.getView();
      this.reportPreparedPlaybackReady(session.state, result);
      if (result === "applied") {
        await this.setLocalSyncStatus("in_sync");
      } else if (result === "track_unavailable") {
        session.lastError = "Could not load the party track. Try again.";
        await this.setLocalSyncStatus("track_unavailable");
      } else {
        await this.handlePlaybackResult(result);
      }
    } finally {
      if (this.session === session) {
        this.hostResumeInFlight = false;
      }
    }

    // If the server released playbackPreparation while hostResumeInFlight was
    // true (e.g. while awaiting storage.save), reconcile that missed release
    // immediately so the host is never stranded paused at 0:00.
    if (
      this.session === session &&
      session.localSyncStatus === "in_sync" &&
      session.state?.playback.track &&
      appliedPlaybackKey !== null &&
      playbackKey(session.state.playback) !== appliedPlaybackKey
    ) {
      const releaseResult = await this.playback.reconcile(
        session,
        this.partyTabId ?? undefined,
      );
      if (this.session === session) {
        await this.handlePlaybackResult(releaseResult);
      }
    }
    return this.getView();
  }

  async hostPlayPause(paused: boolean): Promise<SessionView> {
    const session = this.requireSession();
    if (session.state?.hostParticipantId !== session.participantId) {
      throw new Error("Only the host can pause or resume playback.");
    }
    if (!session.state.playback.track) {
      throw new Error("Nothing is playing right now.");
    }
    const local = await this.tabs
      .getPlayback(this.partyTabId ?? undefined)
      .catch(() => null);
    const track =
      local?.track?.videoId === session.state.playback.track.videoId
        ? local.track
        : session.state.playback.track;
    const positionSeconds =
      local?.track?.videoId === session.state.playback.track.videoId
        ? local.positionSeconds
        : session.state.playback.positionSeconds;
    const nextPlayback: PartyPlaybackState = {
      track,
      paused,
      positionSeconds,
      effectiveAtMs: Date.now() + session.client.clockOffsetMs,
    };
    await this.enqueueMutation((operationId, expectedRevision) => ({
      type: "playback.host_state",
      operationId,
      playback: nextPlayback,
      expectedRevision,
    }));
    if (this.session === session) {
      await this.playback.apply(session, this.partyTabId ?? undefined);
    }
    return this.getView();
  }

  async hostSeek(positionSeconds: number): Promise<SessionView> {
    const session = this.requireSession();
    if (session.state?.hostParticipantId !== session.participantId) {
      throw new Error("Only the host can seek playback.");
    }
    if (!session.state.playback.track) {
      throw new Error("Nothing is playing right now.");
    }
    const clampedPosition = Math.max(0, positionSeconds);
    const nextPlayback: PartyPlaybackState = {
      track: session.state.playback.track,
      paused: session.state.playback.paused,
      positionSeconds: clampedPosition,
      effectiveAtMs: Date.now() + session.client.clockOffsetMs,
    };
    await this.enqueueMutation((operationId, expectedRevision) => ({
      type: "playback.host_state",
      operationId,
      playback: nextPlayback,
      expectedRevision,
    }));
    if (this.session === session) {
      await this.playback.apply(session, this.partyTabId ?? undefined);
    }
    return this.getView();
  }

  async updatePermissions(permissions: RoomPermissions): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "permissions.update",
      operationId,
      permissions,
      expectedRevision,
    }));
  }

  async kickParticipant(targetParticipantId: string): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "participant.kick",
      operationId,
      targetParticipantId,
      expectedRevision,
    }));
  }

  async transferHost(targetParticipantId: string): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "host.transfer",
      operationId,
      targetParticipantId,
      expectedRevision,
    }));
  }

  async addTrack(track: Track): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "queue.add",
      operationId,
      track,
      expectedRevision,
    }));
  }

  async removeQueueItem(queueItemId: string): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "queue.remove",
      operationId,
      queueItemId,
      expectedRevision,
    }));
  }

  async clearQueue(): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "queue.clear",
      operationId,
      expectedRevision,
    }));
  }

  async reorderQueue(queueItemIds: string[]): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "queue.reorder",
      operationId,
      queueItemIds,
      expectedRevision,
    }));
  }

  async skip(): Promise<SessionView> {
    return this.enqueueMutation((operationId, expectedRevision) => ({
      type: "playback.skip",
      operationId,
      expectedRevision,
    }));
  }

  async addContextSong(tabId?: number): Promise<void> {
    const track = await this.tabs.getContextSong(tabId);
    if (!track) {
      const message = "No YouTube Music song was detected for that menu action.";
      if (this.session) {
        this.session.lastError = message;
        this.publishState();
      }
      throw new Error(message);
    }
    await this.addTrack(track);
  }

  async handleContentReady(tabId?: number): Promise<void> {
    if (!this.adoptOrMatchesPartyTab(tabId)) return;
    const session = this.session;
    if (!session) return;
    this.pushTabSyncTarget(session);
    const status = session.localSyncStatus;
    if (status !== "navigating" && status !== "in_sync") return;
    const result = await this.playback.apply(session, this.partyTabId ?? undefined);
    if (this.session !== session) return;
    if (session.state?.hostParticipantId === session.participantId) {
      this.clearAutoAdvanceAfterCanonicalApply(session.state, result);
    }
    if (status === "navigating" && result === "applied") {
      await this.setLocalSyncStatus("in_sync");
    } else {
      await this.handlePlaybackResult(result);
    }
  }

  async handleLocalPlaybackEvent(
    event: LocalPlaybackEvent,
    tabId?: number,
  ): Promise<void> {
    const session = this.session;
    if (!session?.state) return;
    if (!this.adoptOrMatchesPartyTab(tabId)) return;

    const isHost = session.state.hostParticipantId === session.participantId;
    if (isHost) {
      await this.handleHostLocalEvent(session, event);
      return;
    }

    if (event.type === "local.ended") return;
    await this.handleGuestPlaybackEvent(event);
  }

  getView(): SessionView {
    const inviteCode = this.session?.state?.inviteCode;
    return {
      roomId: this.session?.roomId ?? null,
      inviteUrl: inviteCode ? apiUrl(`/join/${encodeURIComponent(inviteCode)}`) : undefined,
      partyTabId: this.partyTabId,
      participantId: this.session?.participantId ?? null,
      displayName: this.session?.displayName ?? null,
      localSyncStatus: this.session?.localSyncStatus ?? "not_joined",
      state: this.session?.state ?? null,
      lastError: this.session?.lastError ?? this.terminalError,
    };
  }

  private async leavePreviousSessionRemotely(): Promise<void> {
    const existing = this.session;
    if (!existing) return;
    const previousTabId = this.partyTabId;
    if (previousTabId !== null) {
      void this.tabs.setSyncTarget?.(null, previousTabId);
    }
    void this.api
      .leaveRoom(existing.roomId, existing.participantId, existing.participantToken)
      .catch(() => undefined);
  }

  private async enqueueMutation(
    buildMessage: (operationId: string, expectedRevision: number) => MutationMessage,
  ): Promise<SessionView> {
    const session = this.requireSession();
    const result = await this.mutations.execute(
      session.client,
      this.requireRevision(),
      buildMessage,
    );
    if (!result.accepted) {
      const message = result.error?.message ?? "The room rejected the action.";
      session.lastError = message;
      this.publishState();
      throw new Error(message);
    }
    return this.getView();
  }

  private async connect(credentials: StoredSession): Promise<void> {
    this.resetPlaybackRuntimeState();
    this.session?.client.disconnect();
    this.mutations.reset();
    const client = this.createConnection(credentials);
    this.session = {
      ...credentials,
      client,
      state: null,
      resumeSyncStatus:
        credentials.localSyncStatus === "reconnecting" ||
        credentials.localSyncStatus === "connection_failed"
          ? "ready_to_join"
          : credentials.localSyncStatus,
    };

    client.onSnapshot((state) => {
      if (this.session?.client !== client) return;
      void this.handleSnapshot(state);
    });
    client.onError((message) => {
      if (this.session?.client !== client) return;
      this.session.lastError = message;
      this.publishState();
    });
    client.onConnectionState((state) => {
      if (this.session?.client !== client) return;
      void this.handleConnectionState(state);
    });
    this.startLocalDriftMonitor();
    client.connect();
    client.send({
      type: "participant.status",
      syncStatus: credentials.localSyncStatus,
    });
    this.pushTabSyncTarget(this.session);
    await this.storage.save(credentials);
  }

  private async handleSnapshot(state: PartyRoomState): Promise<void> {
    const session = this.session;
    if (!session) return;
    const previousPlaybackKey = session.state
      ? playbackKey(session.state.playback)
      : null;
    session.state = state;
    this.mutations.observeRevision(state.revision);
    session.lastError = undefined;
    this.pushTabSyncTarget(session);

    const playbackChanged = previousPlaybackKey !== playbackKey(state.playback);
    if (
      playbackChanged &&
      this.shouldReconcileCanonicalPlayback(session, state)
    ) {
      const result = await this.playback.reconcile(
        session,
        this.partyTabId ?? undefined,
      );
      if (this.session !== session) return;
      if (playbackKey(session.state!.playback) !== playbackKey(state.playback)) {
        this.publishState();
        return;
      }
      await this.handlePlaybackResult(result);
      if (this.session !== session) return;
      this.reportPreparedPlaybackReady(state, result);
      if (state.hostParticipantId === session.participantId) {
        this.clearAutoAdvanceAfterCanonicalApply(state, result);
      }
      if (
        !this.hostResumeInFlight &&
        session.localSyncStatus === "ready_to_resume" &&
        result === "applied" &&
        state.playback.track
      ) {
        await this.setLocalSyncStatus("in_sync");
      }
    }
    this.publishState();
  }

  private async handleConnectionState(state: ConnectionState): Promise<void> {
    const session = this.session;
    if (!session) return;

    if (state === "expired") {
      const previousTabId = this.partyTabId;
      this.resetPlaybackRuntimeState();
      session.client.disconnect();
      this.session = null;
      this.partyTabId = null;
      this.mutations.reset();
      if (previousTabId !== null) {
        void this.tabs.setSyncTarget?.(null, previousTabId);
      }
      this.terminalError =
        session.lastError ??
        "This party has expired. Create or join another party.";
      await this.storage.clear();
      this.publishState();
      return;
    }

    if (state === "reconnecting" || state === "failed") {
      if (
        session.localSyncStatus !== "reconnecting" &&
        session.localSyncStatus !== "connection_failed"
      ) {
        session.resumeSyncStatus = session.localSyncStatus;
      }
      session.localSyncStatus =
        state === "failed" ? "connection_failed" : "reconnecting";
      if (state === "failed") {
        session.lastError =
          "Could not reconnect to this party. Automatic retries will continue, or you can leave and start a new session.";
      }
      this.pushTabSyncTarget(session);
      this.publishState();
      return;
    }

    if (
      state !== "connected" ||
      (session.localSyncStatus !== "reconnecting" &&
        session.localSyncStatus !== "connection_failed")
    ) {
      return;
    }
    session.localSyncStatus = session.resumeSyncStatus;
    session.lastError = undefined;
    session.client.send({
      type: "participant.status",
      syncStatus: session.localSyncStatus,
    });
    this.pushTabSyncTarget(session);
    await this.storage.save({
      roomId: session.roomId,
      participantId: session.participantId,
      participantToken: session.participantToken,
      displayName: session.displayName,
      localSyncStatus: session.localSyncStatus,
      partyTabId: this.partyTabId,
    });
    this.publishState();
  }

  private async handleHostLocalEvent(
    session: ActiveSession,
    event: LocalPlaybackEvent,
  ): Promise<void> {
    // Only an actively synchronized host controls room playback. A guest who
    // was promoted to host while still `ready_to_join` or `out_of_sync` must
    // never have their unrelated tab hijacked or skip the room's queue.
    if (session.localSyncStatus !== "in_sync") return;
    if (this.shouldIgnoreHostEventDuringAutoAdvance()) return;
    if (
      event.playback.interruption ||
      (event.playback.buffering && event.type !== "local.ended")
    ) {
      return;
    }

    const previousLocal = this.lastHostLocalPlayback;
    this.lastHostLocalPlayback = event.playback;
    const canonical = session.state?.playback;
    if (
      event.type === "local.seek" &&
      event.playback.track?.videoId === canonical?.track?.videoId &&
      isMidTrackSeek(event.playback)
    ) {
      this.hostCanonicalMaxPositionSeconds = event.playback.positionSeconds;
    }
    if (canonical) this.recordHostCanonicalProgress(event.playback, canonical);

    if (event.type === "local.ended") {
      this.cancelDeferredExternalNavigation();
      if (session.state) await this.advanceAfterTrackEnd(session.state);
      return;
    }

    const canonicalTrackId = canonical?.track?.videoId;
    const localTrackId = event.playback.track?.videoId;
    const playbackDiverged = Boolean(
      canonicalTrackId && localTrackId && canonicalTrackId !== localTrackId,
    );
    const hasCanonicalEndEvidence = Boolean(
      canonicalTrackId &&
        this.lastHostCanonicalPlayback?.track?.videoId === canonicalTrackId &&
        looksLikeNaturalTrackAdvance(
          this.lastHostCanonicalPlayback,
          this.hostCanonicalMaxPositionSeconds,
        ),
    );

    if (playbackDiverged && hasCanonicalEndEvidence) {
      this.cancelDeferredExternalNavigation();
      if (session.state) await this.advanceAfterTrackEnd(session.state);
      return;
    }

    if (
      playbackDiverged &&
      event.type === "local.progress" &&
      this.externalNavTimer === null
    ) {
      const result = await this.playback.reconcile(
        session,
        this.partyTabId ?? undefined,
      );
      if (this.session === session) {
        await this.handlePlaybackResult(result);
      }
      return;
    }

    if (canonical && this.isExternalHostNavigation(event, canonical, previousLocal)) {
      this.scheduleDeferredExternalNavigation();
      return;
    }

    if (event.type === "local.progress") {
      const result = await this.playback.reconcile(
        session,
        this.partyTabId ?? undefined,
      );
      if (this.session === session) {
        await this.handlePlaybackResult(result);
      }
      return;
    }

    await this.handleHostPlaybackEvent(event);
  }

  private isExternalHostNavigation(
    event: LocalPlaybackEvent,
    canonical: PartyPlaybackState,
    previousLocal: LocalPlaybackState | null,
  ): boolean {
    if (event.type !== "local.track_changed") return false;
    if (this.pendingAutoAdvance) return false;
    const localTrack = event.playback.track;
    if (!localTrack || !canonical.track) return false;
    if (
      previousLocal?.track?.videoId === canonical.track.videoId &&
      isNearTrackEnd(previousLocal)
    ) {
      return false;
    }
    return localTrack.videoId !== canonical.track.videoId;
  }

  private shouldReconcileCanonicalPlayback(
    session: ActiveSession,
    state: PartyRoomState,
  ): boolean {
    if (this.hostResumeInFlight || this.hostRequeueInFlight) return false;
    // Do not echo-reconcile the host's own play/pause/seek snapshot back onto
    // the host's player, which otherwise causes pitch glitches and input blackouts.
    if (
      state.hostParticipantId === session.participantId &&
      !state.playbackPreparation &&
      Date.now() - this.lastHostSentAtMs < HOST_SELF_ECHO_WINDOW_MS &&
      state.playback.track?.videoId === this.lastHostSentTrackId &&
      state.playback.paused === this.lastHostSentPaused
    ) {
      return false;
    }
    if (
      session.localSyncStatus === "in_sync" ||
      session.localSyncStatus === "out_of_sync"
    ) {
      return true;
    }
    if (
      session.localSyncStatus === "ready_to_resume" &&
      state.playback.track !== null
    ) {
      return true;
    }
    return false;
  }

  private recordHostCanonicalProgress(
    playback: LocalPlaybackState,
    canonical: PartyPlaybackState,
  ): void {
    const videoId = canonical.track?.videoId;
    if (!videoId || playback.track?.videoId !== videoId) return;
    this.lastHostCanonicalPlayback = playback;
    if (this.hostCanonicalMaxTrackId !== videoId) {
      this.hostCanonicalMaxTrackId = videoId;
      this.hostCanonicalMaxPositionSeconds = 0;
    }
    this.hostCanonicalMaxPositionSeconds = Math.max(
      this.hostCanonicalMaxPositionSeconds,
      playback.positionSeconds,
    );
  }

  private resetHostCanonicalTracking(videoId: string): void {
    this.hostCanonicalMaxTrackId = videoId;
    this.hostCanonicalMaxPositionSeconds = 0;
    this.lastHostCanonicalPlayback = null;
    this.lastHostLocalPlayback = null;
    this.lastPlaybackReadyId = null;
  }

  private cancelDeferredExternalNavigation(): void {
    if (!this.externalNavTimer) return;
    clearTimeout(this.externalNavTimer);
    this.externalNavTimer = null;
  }

  private resetPlaybackRuntimeState(): Promise<void> {
    const cancellation = this.playback.reset();
    this.cancelDeferredExternalNavigation();
    this.stopLocalDriftMonitor();
    this.lastAutoAdvanceKey = null;
    this.pendingAutoAdvance = null;
    this.hostRequeueInFlight = false;
    this.hostResumeInFlight = false;
    this.lastHostSentTrackId = null;
    this.lastHostSentPaused = null;
    this.lastHostSentAtMs = 0;
    this.hostCanonicalMaxTrackId = null;
    this.hostCanonicalMaxPositionSeconds = 0;
    this.lastHostCanonicalPlayback = null;
    this.lastHostLocalPlayback = null;
    this.lastLocalDriftCorrectionAtMs = 0;
    this.guestAdBreakActive = false;
    this.lastPlaybackReadyId = null;
    this.resetPlaybackFailures();
    return cancellation;
  }

  private startLocalDriftMonitor(): void {
    if (this.localDriftMonitorTimer) return;
    this.localDriftMonitorTimer = setInterval(() => {
      void this.monitorLocalGuestDrift();
    }, LOCAL_DRIFT_MONITOR_INTERVAL_MS);
    (
      this.localDriftMonitorTimer as unknown as { unref?: () => void }
    ).unref?.();
  }

  private stopLocalDriftMonitor(): void {
    if (!this.localDriftMonitorTimer) return;
    clearInterval(this.localDriftMonitorTimer);
    this.localDriftMonitorTimer = null;
    this.localDriftMonitorInFlight = false;
  }

  private async monitorLocalGuestDrift(): Promise<void> {
    if (this.localDriftMonitorInFlight) return;
    const session = this.session;
    if (!session?.state) return;
    if (session.localSyncStatus !== "in_sync") return;
    if (session.state.hostParticipantId === session.participantId) return;
    if (!session.state.playback.track) return;
    // Never poll tabs while the room is paused (unless preparing).
    if (session.state.playback.paused && !session.state.playbackPreparation) {
      return;
    }
    if (
      Date.now() - this.lastLocalDriftCorrectionAtMs <
      LOCAL_DRIFT_CORRECTION_COOLDOWN_MS
    ) {
      return;
    }

    this.localDriftMonitorInFlight = true;
    const state = session.state;
    try {
      const result = await this.playback.reconcile(
        session,
        this.partyTabId ?? undefined,
      );
      if (this.session !== session) return;
      if (playbackKey(session.state!.playback) !== playbackKey(state.playback)) {
        return;
      }
      if (result !== "unchanged") {
        this.lastLocalDriftCorrectionAtMs = Date.now();
      }
      await this.handlePlaybackResult(result);
      this.reportPreparedPlaybackReady(state, result);
    } finally {
      this.localDriftMonitorInFlight = false;
    }
  }

  private scheduleDeferredExternalNavigation(): void {
    this.cancelDeferredExternalNavigation();
    const session = this.session;
    this.externalNavTimer = setTimeout(() => {
      this.externalNavTimer = null;
      if (this.session !== session) return;
      void this.handleHostExternalNavigation();
    }, EXTERNAL_NAV_DEFER_MS);
  }

  private async waitForCanonicalPlayback(
    session: ActiveSession,
  ): Promise<PartyPlaybackState | null> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && this.session === session) {
      const playback = session.state?.playback;
      if (playback?.track) return playback;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    return this.session === session ? session.state?.playback ?? null : null;
  }

  private async handleHostExternalNavigation(): Promise<void> {
    const session = this.session;
    if (!session?.state || session.localSyncStatus !== "in_sync") return;

    const canonical = session.state.playback;
    if (!canonical.track) return;
    const localTrackId = this.lastHostLocalPlayback?.track?.videoId;
    if (!localTrackId || localTrackId === canonical.track.videoId) return;

    if (this.hostRequeueInFlight) return;
    this.hostRequeueInFlight = true;
    try {
      const observedTrack = this.lastHostCanonicalPlayback?.track;
      const requeueTrack =
        observedTrack?.videoId === canonical.track.videoId
          ? {
              ...canonical.track,
              title: observedTrack.title ?? canonical.track.title,
              artist: observedTrack.artist ?? canonical.track.artist,
              thumbnailUrl:
                observedTrack.thumbnailUrl ?? canonical.track.thumbnailUrl,
            }
          : canonical.track;
      await this.enqueueMutation((operationId, expectedRevision) => ({
        type: "playback.host_requeue",
        operationId,
        track: requeueTrack,
        expectedRevision,
      }));
      if (this.session !== session) return;
      await this.setLocalSyncStatus("ready_to_resume");
    } finally {
      if (this.session === session) {
        this.hostRequeueInFlight = false;
      }
    }
  }

  private async handleHostPlaybackEvent(event: LocalPlaybackEvent): Promise<void> {
    if (
      event.type !== "local.play" &&
      event.type !== "local.pause" &&
      event.type !== "local.seek" &&
      event.type !== "local.track_changed"
    ) {
      return;
    }
    if (!event.playback.track) return;

    const canonicalTrack = this.session?.state?.playback.track;
    if (canonicalTrack && event.playback.track.videoId !== canonicalTrack.videoId) {
      return;
    }

    this.lastHostSentTrackId = event.playback.track.videoId;
    this.lastHostSentPaused = event.playback.paused;
    this.lastHostSentAtMs = Date.now();

    await this.enqueueMutation((operationId, expectedRevision) => ({
      type: "playback.host_state",
      operationId,
      playback: localToPartyPlayback(
        event.playback,
        Date.now() + (this.session?.client.clockOffsetMs ?? 0),
      ),
      expectedRevision,
    }));
  }

  private async advanceAfterTrackEnd(state: PartyRoomState): Promise<void> {
    const session = this.session;
    if (!session) return;
    const key = `${state.revision}:${state.playback.track?.videoId ?? "none"}`;
    if (this.lastAutoAdvanceKey === key) return;
    this.lastAutoAdvanceKey = key;
    this.pendingAutoAdvance = {
      key,
      revision: state.revision,
      startedAtMs: Date.now(),
    };

    try {
      await this.skip();
    } catch (error) {
      if (this.session === session) {
        this.lastAutoAdvanceKey = null;
        this.pendingAutoAdvance = null;
      }
      throw error;
    }
  }

  private shouldIgnoreHostEventDuringAutoAdvance(): boolean {
    const pending = this.pendingAutoAdvance;
    if (!pending) return false;
    if (Date.now() - pending.startedAtMs > AUTO_ADVANCE_EVENT_SUPPRESSION_MS) {
      this.pendingAutoAdvance = null;
      return false;
    }
    return true;
  }

  private clearAutoAdvanceAfterCanonicalApply(
    state: PartyRoomState,
    result: PlaybackSyncResult,
  ): void {
    const pending = this.pendingAutoAdvance;
    if (!pending) return;
    if (state.revision <= pending.revision) return;
    if (result !== "applied" && result !== "unchanged" && result !== "correcting") {
      return;
    }
    this.pendingAutoAdvance = null;
  }

  private async handleGuestPlaybackEvent(event: LocalPlaybackEvent): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (session.localSyncStatus !== "in_sync") return;

    if (event.playback.interruption === "advertisement") {
      this.guestAdBreakActive = true;
      return;
    }

    if (this.guestAdBreakActive) {
      this.guestAdBreakActive = false;
      if (session.state?.playback.track) {
        const result = await this.playback.apply(
          session,
          this.partyTabId ?? undefined,
        );
        if (this.session !== session) return;
        if (result === "applied") {
          await this.setLocalSyncStatus("in_sync");
        } else {
          await this.handlePlaybackResult(result);
        }
      }
      return;
    }

    const decision = this.playback.decideGuestAction(event, session);
    switch (decision) {
      case "track_unavailable":
        await this.setLocalSyncStatus("track_unavailable");
        return;

      case "reconcile": {
        const result = await this.playback.reconcile(
          session,
          this.partyTabId ?? undefined,
        );
        if (this.session !== session) return;
        await this.handlePlaybackResult(result);
        return;
      }

      case "ignore":
        return;
    }
  }

  private async handlePlaybackResult(result: PlaybackSyncResult): Promise<void> {
    const session = this.requireSession();
    if (
      result === "applied" ||
      result === "unchanged" ||
      result === "correcting"
    ) {
      this.resetPlaybackFailures();
      if (
        session.localSyncStatus === "out_of_sync" ||
        session.localSyncStatus === "track_unavailable"
      ) {
        await this.setLocalSyncStatus("in_sync");
      }
      return;
    }

    if (result === "navigating") {
      this.resetPlaybackFailures();
      await this.setLocalSyncStatus("navigating");
    } else if (result === "autoplay_blocked") {
      session.lastError =
        "Chrome blocked automatic playback. Interact with YouTube Music, then click Rejoin playback.";
      await this.setLocalSyncStatus("out_of_sync");
    } else if (result === "out_of_sync") {
      const failureCount = this.recordPlaybackFailure();
      if (failureCount >= PLAYBACK_FAILURES_BEFORE_MANUAL_RECOVERY) {
        session.lastError =
          "Playback could not stay synchronized. Click Rejoin playback to resync.";
        await this.setLocalSyncStatus("out_of_sync");
      }
    } else if (result === "track_unavailable") {
      const failureCount = this.recordPlaybackFailure();
      if (
        session.localSyncStatus !== "in_sync" ||
        failureCount >= PLAYBACK_FAILURES_BEFORE_MANUAL_RECOVERY
      ) {
        await this.setLocalSyncStatus("track_unavailable");
      }
    }
  }

  private recordPlaybackFailure(): number {
    const key = this.session?.state?.playback.track?.videoId ?? null;
    if (this.playbackFailureKey !== key) {
      this.playbackFailureKey = key;
      this.playbackFailureCount = 0;
    }
    this.playbackFailureCount += 1;
    return this.playbackFailureCount;
  }

  private resetPlaybackFailures(): void {
    this.playbackFailureKey = null;
    this.playbackFailureCount = 0;
  }

  private reportPreparedPlaybackReady(
    state: PartyRoomState | null,
    result: PlaybackSyncResult,
  ): void {
    const session = this.session;
    const preparation = state?.playbackPreparation;
    if (
      !session ||
      !preparation ||
      (result !== "applied" && result !== "unchanged") ||
      !preparation.eligibleParticipantIds.includes(session.participantId)
    ) {
      return;
    }
    if (preparation.readyParticipantIds.includes(session.participantId)) {
      this.lastPlaybackReadyId = preparation.playbackId;
      return;
    }
    if (this.lastPlaybackReadyId === preparation.playbackId) return;
    this.lastPlaybackReadyId = preparation.playbackId;
    session.client.send({
      type: "playback.ready",
      playbackId: preparation.playbackId,
    });
  }

  private async setLocalSyncStatus(status: SyncStatus): Promise<void> {
    const session = this.requireSession();
    if (session.localSyncStatus === status) return;
    session.localSyncStatus = status;
    session.client.send({ type: "participant.status", syncStatus: status });
    this.pushTabSyncTarget(session);
    await this.storage.save({
      roomId: session.roomId,
      participantId: session.participantId,
      participantToken: session.participantToken,
      displayName: session.displayName,
      localSyncStatus: status,
      partyTabId: this.partyTabId,
    });
    this.publishState();
  }

  private pushTabSyncTarget(session: ActiveSession): void {
    if (this.partyTabId === null || !this.tabs.setSyncTarget) return;
    const role =
      session.state?.hostParticipantId === session.participantId
        ? "host"
        : "guest";
    const target: TabSyncTarget = {
      active: true,
      role,
      syncStatus: session.localSyncStatus,
      playback: session.state?.playback ?? null,
      preparingPlaybackId: session.state?.playbackPreparation?.playbackId ?? null,
      serverClockOffsetMs: session.client.clockOffsetMs,
    };
    void this.tabs.setSyncTarget(target, this.partyTabId);
  }

  private adoptOrMatchesPartyTab(tabId?: number): boolean {
    if (tabId == null) return true;
    return this.partyTabId === tabId;
  }

  private async bindPlaybackTab(session: ActiveSession): Promise<boolean> {
    let tabId =
      this.partyTabId !== null
        ? await this.tabs.resolvePartyTabId(this.partyTabId)
        : null;
    if (this.session !== session) return false;
    if (tabId === null) tabId = await this.tabs.resolvePartyTabId();
    if (this.session !== session) return false;
    if (tabId === null) {
      throw new Error("Open YouTube Music, then Rejoin playback.");
    }
    const previousTabId = this.partyTabId;
    if (tabId !== previousTabId) {
      if (previousTabId !== null) {
        void this.tabs.setSyncTarget?.(null, previousTabId);
      }
      await this.playback.reset();
    }
    if (this.session !== session) return false;
    this.partyTabId = tabId;
    this.pushTabSyncTarget(session);
    await this.storage.save({
      roomId: session.roomId,
      participantId: session.participantId,
      participantToken: session.participantToken,
      displayName: session.displayName,
      localSyncStatus: session.localSyncStatus,
      partyTabId: tabId,
    });
    return this.session === session;
  }

  private requireSession(): ActiveSession {
    if (!this.session) throw new Error("Join or create a party first.");
    return this.session;
  }

  private requireRevision(): number {
    const revision = this.requireSession().state?.revision;
    if (!revision) throw new Error("Room snapshot is not ready yet.");
    return revision;
  }

  private publishState(): void {
    this.onStateChanged(this.getView());
  }
}

export type PartyControllerRequest = Extract<
  ExtensionRequest,
  { type: `party.${string}` | "content.localPlaybackEvent" | "content.ready" }
>;
