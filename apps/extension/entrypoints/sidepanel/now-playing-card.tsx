import { useEffect, useState } from "react";
import {
  currentPlaybackPositionSeconds,
  type PartyRoomState,
  type SyncStatus,
} from "@ytm-party/shared";
import { summarizePartySync } from "./room-presentation";
import type { PartyAction } from "./use-party-session";

type NowPlayingCardProps = {
  state: PartyRoomState | null;
  localSyncStatus: SyncStatus;
  isHost: boolean;
  canSkip: boolean;
  isPending: (actionName: string) => boolean;
  act: PartyAction;
};

export function NowPlayingCard({
  state,
  localSyncStatus,
  isHost,
  canSkip,
  isPending,
  act,
}: NowPlayingCardProps) {
  const playback = state?.playback ?? null;
  const track = playback?.track ?? null;
  const preparation = state?.playbackPreparation;
  const partySync = summarizePartySync(state?.participants ?? []);
  const hasAnythingToSkip = Boolean(track || (state?.queue.length ?? 0) > 0);
  const needsSyncAction =
    localSyncStatus === "ready_to_join" ||
    localSyncStatus === "out_of_sync" ||
    localSyncStatus === "track_unavailable" ||
    localSyncStatus === "ready_to_resume";

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!playback?.track || playback.paused) return;
    const interval = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(interval);
  }, [playback?.track?.videoId, playback?.paused, playback?.effectiveAtMs]);

  const elapsedSeconds = playback?.track
    ? currentPlaybackPositionSeconds(playback, nowMs)
    : 0;
  const durationSeconds = track?.durationSeconds;
  const progressPercent =
    durationSeconds && durationSeconds > 0
      ? Math.min(100, Math.max(0, (elapsedSeconds / durationSeconds) * 100))
      : null;

  return (
    <section className="card now-playing-card" aria-labelledby="now-playing-title">
      <div className="now-playing-header">
        <div className="now-playing-eyebrow">
          <p className="label">Now playing</p>
          {track ? (
            <span className="playback-state-chip">
              {preparation
                ? `Syncing (${preparation.readyParticipantIds.length}/${preparation.eligibleParticipantIds.length})`
                : playback?.paused
                  ? "Paused"
                  : "Playing"}
            </span>
          ) : null}
        </div>
        <div className="now-playing-header-controls">
          {isHost && track ? (
            <button
              className="control-pill"
              type="button"
              disabled={isPending("host-play-pause")}
              aria-label={playback?.paused ? "Resume room playback" : "Pause room playback"}
              onClick={() =>
                void act("host-play-pause", {
                  type: "party.hostPlayPause",
                  paused: !playback?.paused,
                })
              }
            >
              {playback?.paused ? (
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path d="M7 5.5v13l11-6.5-11-6.5Z" />
                </svg>
              ) : (
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path d="M7 5h3.5v14H7V5Zm6.5 0H17v14h-3.5V5Z" />
                </svg>
              )}
            </button>
          ) : null}
          <button
            className="skip-button"
            type="button"
            disabled={!canSkip || !hasAnythingToSkip || isPending("skip")}
            title={
              !hasAnythingToSkip
                ? "Add a song before skipping"
                : canSkip
                  ? "Play the next queued song"
                  : "The host has disabled guest skipping"
            }
            onClick={() =>
              void act("skip", { type: "party.skip" }, "Skipped to the next song.")
            }
          >
            {isPending("skip") ? "Skipping..." : "Skip"}
            <svg aria-hidden="true" viewBox="0 0 24 24">
              <path d="m6 6 9 6-9 6V6Zm11 0v12" />
            </svg>
          </button>
        </div>
      </div>

      <div className="now-playing-layout">
        <span className="now-playing-artwork" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M15 4.5v10.1a3.5 3.5 0 1 1-1.5-2.87V7.15l-6 1.42v8.03A3.5 3.5 0 1 1 6 13.73V7.38l9-2.13V4.5Z" />
          </svg>
          {track ? (
            <img
              key={track.videoId}
              src={track.thumbnailUrl ?? youtubeThumbnailUrl(track.videoId)}
              alt=""
              decoding="async"
              onError={(event) => {
                const fallbackUrl = youtubeThumbnailUrl(track.videoId);
                if (event.currentTarget.src !== fallbackUrl) {
                  event.currentTarget.src = fallbackUrl;
                } else {
                  event.currentTarget.hidden = true;
                }
              }}
            />
          ) : null}
        </span>
        <div className="now-playing-details">
          <h1 id="now-playing-title">
            {track?.title ?? "Nothing playing yet"}
          </h1>
          <p className="now-playing-artist">
            {track?.artist ??
              (track
                ? "Unknown artist"
                : "Choose a song in YouTube Music to get started")}
          </p>
          <span className={`track-sync tone-${partySync.tone}`}>
            <span className="status-dot" aria-hidden="true" />
            {partySync.label}
          </span>
        </div>
      </div>

      {track ? (
        <div className="progress-row">
          <span className="time-code">{formatTime(elapsedSeconds)}</span>
          {progressPercent !== null ? (
            <div className="progress-track" aria-hidden="true">
              <div
                className="progress-fill"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
          ) : (
            <div className="progress-track indeterminate" aria-hidden="true" />
          )}
          {durationSeconds ? (
            <span className="time-code">{formatTime(durationSeconds)}</span>
          ) : null}
        </div>
      ) : null}

      {needsSyncAction ? (
        <div className="playback-actions">
          {localSyncStatus === "ready_to_join" ? (
            <button
              className="primary"
              type="button"
              disabled={isPending("join-playback")}
              onClick={() =>
                void act(
                  "join-playback",
                  { type: "party.joinPlayback" },
                  "Playback joined.",
                )
              }
            >
              {isPending("join-playback") ? "Joining..." : "Join playback"}
            </button>
          ) : null}
          {localSyncStatus === "out_of_sync" ||
          localSyncStatus === "track_unavailable" ? (
            <button
              className="primary"
              type="button"
              disabled={isPending("rejoin-playback")}
              onClick={() =>
                void act(
                  "rejoin-playback",
                  { type: "party.rejoinPlayback" },
                  "Playback synchronized.",
                )
              }
            >
              {isPending("rejoin-playback") ? "Rejoining..." : "Rejoin playback"}
            </button>
          ) : null}
          {localSyncStatus === "ready_to_resume" ? (
            <button
              className="primary"
              type="button"
              disabled={isPending("resume-playback")}
              onClick={() =>
                void act(
                  "resume-playback",
                  { type: "party.resumePlayback" },
                  "Playback resumed.",
                )
              }
            >
              {isPending("resume-playback") ? "Resuming..." : "Resume"}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function youtubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
}
