import { defineContentScript } from "wxt/utils/define-content-script";
import type { ExtensionRequest, TabSyncTarget } from "@ytm-party/shared";
import { browser } from "../src/browser";
import { cancelPlaybackCommand, runPlaybackCommand } from "../src/playback-commands";
import {
  adjustPlaybackRate,
  applyPlayback,
  getAdapterDiagnostics,
  getLastVerifiedVideoId,
  getPlaybackState,
  isLocalEventSuppressed,
  observePlayback,
} from "../src/youtube-music-adapter";
import { LocalPllSyncEngine } from "../src/youtube-music/local-sync-engine";
import { installPartyMenuIntegration } from "../src/youtube-music/party-menu";
import {
  findMediaElement,
  isAdShowing,
  readPlaybackState,
} from "../src/youtube-music/selectors";
import {
  installTrackSelectionCapture,
  TrackSelectionStore,
} from "../src/youtube-music/track-selection";
import {
  readInviteCodeFromLocation,
  removeInviteCodeFromLocation,
} from "../src/youtube-music/invite-link";
import { installInvitePrompt } from "../src/youtube-music/invite-prompt";

const trackSelection = new TrackSelectionStore();

export default defineContentScript({
  matches: ["https://music.youtube.com/*"],
  main() {
    installTrackSelectionCapture(trackSelection);
    installPartyMenuIntegration(trackSelection);

    const inviteCode = readInviteCodeFromLocation(location.href);
    if (inviteCode) {
      installInvitePrompt({
        inviteCode,
        prepareInvite: () =>
          browser.runtime.sendMessage({
            type: "party.prepareInvite",
            inviteCode,
          } satisfies ExtensionRequest),
        onComplete: () => {
          history.replaceState(
            history.state,
            "",
            removeInviteCodeFromLocation(location.href),
          );
        },
      });
    }

    Object.assign(window, {
      __ytmPartyDiagnostics: () => getAdapterDiagnostics(trackSelection.peek()),
    });

    // Stay completely dormant (zero polling, zero SW wake-ups) when this tab
    // is not actively participating in a party.
    let stopObservingPlayback: (() => void) | null = null;
    const syncEngine = new LocalPllSyncEngine({
      findMedia: findMediaElement,
      getVerifiedVideoId: getLastVerifiedVideoId,
      isSuppressed: isLocalEventSuppressed,
      isAdOrUnavailable: () => {
        if (isAdShowing()) return true;
        return Boolean(readPlaybackState(null).interruption);
      },
      onHardSyncNeeded: () => {
        void browser.runtime
          .sendMessage({
            type: "content.localPlaybackEvent",
            event: {
              type: "local.progress",
              playback: readPlaybackState(
                getLastVerifiedVideoId()
                  ? { videoId: getLastVerifiedVideoId()! }
                  : null,
              ),
            },
          } satisfies ExtensionRequest)
          .catch(() => undefined);
      },
    });

    const applySyncTarget = (target: TabSyncTarget | null) => {
      if (target?.active) {
        if (!stopObservingPlayback) {
          stopObservingPlayback = observePlayback((event) => {
            void browser.runtime
              .sendMessage({
                type: "content.localPlaybackEvent",
                event,
              } satisfies ExtensionRequest)
              .catch(() => undefined);
          });
        }
        syncEngine.setTarget(target);
      } else {
        stopObservingPlayback?.();
        stopObservingPlayback = null;
        syncEngine.setTarget(null);
      }
    };

    browser.runtime.onMessage.addListener(
      (message: ExtensionRequest, _sender, sendResponse) => {
        if (!isContentCommand(message)) return false;
        void handleMessage(message, applySyncTarget)
          .then((data) => sendResponse({ ok: true, data }))
          .catch((error: Error) => sendResponse({ ok: false, error: error.message }));
        return true;
      },
    );

    void browser.runtime
      .sendMessage({
        type: "content.ready",
      } satisfies ExtensionRequest)
      .catch(() => undefined);
  },
});

type ContentCommand = Extract<
  ExtensionRequest,
  {
    type:
      | "content.getPlayback"
      | "content.applyPlayback"
      | "content.adjustPlaybackRate"
      | "content.cancelPlayback"
      | "content.setSyncTarget"
      | "content.getContextSong"
      | "content.getDiagnostics";
  }
>;

function isContentCommand(message: ExtensionRequest): message is ContentCommand {
  return (
    message.type === "content.getPlayback" ||
    message.type === "content.applyPlayback" ||
    message.type === "content.adjustPlaybackRate" ||
    message.type === "content.cancelPlayback" ||
    message.type === "content.setSyncTarget" ||
    message.type === "content.getContextSong" ||
    message.type === "content.getDiagnostics"
  );
}

async function handleMessage(
  message: ContentCommand,
  applySyncTarget: (target: TabSyncTarget | null) => void,
): Promise<unknown> {
  switch (message.type) {
    case "content.getPlayback":
      return getPlaybackState();

    case "content.applyPlayback":
      return runPlaybackCommand(message.commandId, (signal) =>
        applyPlayback(message.playback, signal),
      );

    case "content.adjustPlaybackRate":
      return runPlaybackCommand(message.commandId, (signal) =>
        adjustPlaybackRate(message.playbackRate, message.durationMs, signal),
      );

    case "content.cancelPlayback":
      cancelPlaybackCommand(message.commandId);
      return null;

    case "content.setSyncTarget":
      applySyncTarget(message.target);
      return null;

    case "content.getContextSong":
      return trackSelection.take();

    case "content.getDiagnostics":
      return getAdapterDiagnostics(trackSelection.peek());
  }
}
