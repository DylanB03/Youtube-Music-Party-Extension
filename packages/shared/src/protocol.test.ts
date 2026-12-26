import { describe, expect, it } from "vitest";
import {
  isClientMessage,
  isPartyPlaybackState,
  isRoomPermissions,
  isSafeThumbnailUrl,
  isServerMessage,
  isSyncStatus,
  isTrack,
  normalizeRoomPermissions,
  sanitizeTrack,
  trackFieldLimits,
} from "./protocol";

describe("protocol limits and security validation", () => {
  it("accepts bounded track metadata with trusted thumbnails", () => {
    expect(
      isTrack({
        videoId: "dQw4w9WgXcQ",
        title: "Title",
        artist: "Artist",
        thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
        durationSeconds: 120,
      }),
    ).toBe(true);
    expect(
      isTrack({
        videoId: "track_1-a",
        thumbnailUrl: "https://lh3.googleusercontent.com/abc=w226-h226-l90-rj",
      }),
    ).toBe(true);
  });

  it("rejects oversized, invalid, or unsafe track metadata", () => {
    expect(isTrack({ videoId: "x".repeat(trackFieldLimits.videoId + 1) })).toBe(false);
    expect(isTrack({ videoId: "bad id with spaces" })).toBe(false);
    expect(isTrack({ videoId: "../escape" })).toBe(false);
    expect(isTrack({ videoId: "track", title: "x".repeat(trackFieldLimits.title + 1) })).toBe(false);
    expect(isTrack({ videoId: "track", durationSeconds: -1 })).toBe(false);
    expect(
      isTrack({
        videoId: "track",
        thumbnailUrl: "https://attacker.example/track-ip.png",
      }),
    ).toBe(false);
    expect(
      isTrack({
        videoId: "track",
        thumbnailUrl: "http://127.0.0.1:8080/ssrf",
      }),
    ).toBe(false);
    expect(
      isTrack({
        videoId: "track",
        thumbnailUrl: "data:image/svg+xml,<svg/>",
      }),
    ).toBe(false);
  });

  it("strips untrusted thumbnails during track sanitization", () => {
    expect(
      sanitizeTrack({
        videoId: "abc123",
        title: "  Song  ",
        artist: "  Artist ",
        thumbnailUrl: "https://evil.example/pixel.gif",
      }),
    ).toEqual({
      videoId: "abc123",
      title: "Song",
      artist: "Artist",
    });
    expect(isSafeThumbnailUrl("https://i.ytimg.com/vi/abc/mqdefault.jpg")).toBe(true);
    expect(isSafeThumbnailUrl("http://i.ytimg.com/vi/abc/mqdefault.jpg")).toBe(false);
  });

  it("rejects negative or unbounded playback positions", () => {
    expect(
      isPartyPlaybackState({
        track: { videoId: "abc" },
        paused: false,
        positionSeconds: -5,
        effectiveAtMs: 1_000,
      }),
    ).toBe(false);
    expect(
      isPartyPlaybackState({
        track: { videoId: "abc" },
        paused: false,
        positionSeconds: 1e12,
        effectiveAtMs: 1_000,
      }),
    ).toBe(false);
  });
});

describe("sync status validation", () => {
  it("accepts recovery statuses", () => {
    expect(isSyncStatus("ready_to_resume")).toBe(true);
    expect(isSyncStatus("connection_failed")).toBe(true);
  });

  it("rejects unknown sync statuses", () => {
    expect(isSyncStatus("paused")).toBe(false);
    expect(isSyncStatus(undefined)).toBe(false);
  });
});

describe("client message validation", () => {
  it("accepts bounded playback readiness generations", () => {
    expect(
      isClientMessage({
        type: "playback.ready",
        playbackId: "playback-1",
      }),
    ).toBe(true);
    expect(
      isClientMessage({
        type: "playback.ready",
        playbackId: "",
      }),
    ).toBe(false);
  });

  it("accepts old permission payloads and normalizes the newer delete permission", () => {
    const permissions = {
      guestsCanSkip: true,
      guestsCanAddToQueue: false,
    };

    expect(isRoomPermissions(permissions)).toBe(true);
    expect(normalizeRoomPermissions(permissions)).toEqual({
      guestsCanSkip: true,
      guestsCanAddToQueue: false,
      guestsCanRemoveFromQueue: false,
    });
    expect(
      isClientMessage({
        type: "permissions.update",
        operationId: "op-permissions",
        permissions,
        expectedRevision: 4,
      }),
    ).toBe(true);
  });

  it("accepts participant leave, kick, host transfer, and queue clear mutations", () => {
    expect(
      isClientMessage({
        type: "participant.leave",
        operationId: "op-leave",
        expectedRevision: 4,
      }),
    ).toBe(true);
    expect(
      isClientMessage({
        type: "participant.kick",
        operationId: "op-kick",
        targetParticipantId: "guest-1",
        expectedRevision: 4,
      }),
    ).toBe(true);
    expect(
      isClientMessage({
        type: "host.transfer",
        operationId: "op-transfer",
        targetParticipantId: "guest-1",
        expectedRevision: 4,
      }),
    ).toBe(true);
    expect(
      isClientMessage({
        type: "queue.clear",
        operationId: "op-clear",
        expectedRevision: 4,
      }),
    ).toBe(true);
  });

  it("rejects empty queue removal IDs and oversized reorder lists", () => {
    expect(
      isClientMessage({
        type: "queue.remove",
        operationId: "op-rm",
        queueItemId: "",
        expectedRevision: 2,
      }),
    ).toBe(false);
    expect(
      isClientMessage({
        type: "queue.reorder",
        operationId: "op-re",
        queueItemIds: Array.from({ length: 501 }, (_, i) => `q-${i}`),
        expectedRevision: 2,
      }),
    ).toBe(false);
  });

  it("accepts a host requeue mutation", () => {
    expect(
      isClientMessage({
        type: "playback.host_requeue",
        operationId: "op-1",
        track: { videoId: "current", title: "Correct Song" },
        expectedRevision: 4,
      }),
    ).toBe(true);
  });

  it("rejects invalid host requeue metadata", () => {
    expect(
      isClientMessage({
        type: "playback.host_requeue",
        operationId: "op-1",
        track: { videoId: "" },
        expectedRevision: 4,
      }),
    ).toBe(false);
  });

  it("rejects a host requeue mutation with an invalid revision", () => {
    expect(
      isClientMessage({
        type: "playback.host_requeue",
        operationId: "op-1",
        expectedRevision: 0,
      }),
    ).toBe(false);
  });
});

describe("server message validation", () => {
  it("accepts a complete room snapshot with connected flags and protocolVersion", () => {
    expect(
      isServerMessage({
        type: "room.snapshot",
        state: {
          roomId: "room",
          revision: 1,
          protocolVersion: 2,
          hostParticipantId: "host",
          permissions: {
            guestsCanSkip: false,
            guestsCanAddToQueue: true,
            guestsCanRemoveFromQueue: false,
          },
          playback: {
            track: { videoId: "track" },
            paused: true,
            positionSeconds: 0,
            effectiveAtMs: 1,
            playbackId: "playback-1",
          },
          playbackPreparation: {
            playbackId: "playback-1",
            deadlineAtMs: 8_000,
            eligibleParticipantIds: ["host"],
            readyParticipantIds: [],
          },
          queue: [],
          participants: [
            {
              participantId: "host",
              displayName: "Host",
              role: "host",
              syncStatus: "in_sync",
              connected: true,
              connectedAtMs: 1,
              lastSeenAtMs: 1,
            },
          ],
        },
      }),
    ).toBe(true);
  });

  it("rejects malformed snapshots and operation results", () => {
    expect(
      isServerMessage({
        type: "room.snapshot",
        state: { roomId: "room", revision: "wrong" },
      }),
    ).toBe(false);
    expect(
      isServerMessage({
        type: "operation.result",
        operationId: "operation",
        accepted: true,
        revision: Number.NaN,
      }),
    ).toBe(false);
  });
});
