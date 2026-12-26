import type { Track } from "@ytm-party/shared";
import { readMainWorldElementVideoId } from "./page-bridge";
import {
  findSongRowFromEvent,
  findTrackFromEvent,
  findTrackFromTarget,
  isSongMenuEvent,
  readTrackMetadataFromRow,
} from "./selectors";

const DEFAULT_SELECTION_TTL_MS = 2 * 60_000;

type StoredSelection = {
  track: Track;
  capturedAtMs: number;
};

export class TrackSelectionStore {
  private selection: StoredSelection | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = DEFAULT_SELECTION_TTL_MS,
  ) {}

  capture(target: EventTarget | null): Track | null {
    const track = findTrackFromTarget(target);
    if (!track) {
      this.selection = null;
      return null;
    }

    this.remember(track);
    return track;
  }

  remember(track: Track): void {
    this.selection = {
      track,
      capturedAtMs: this.now(),
    };
  }

  peek(): Track | null {
    if (!this.selection) return null;
    if (this.now() - this.selection.capturedAtMs > this.ttlMs) {
      this.selection = null;
      return null;
    }
    return this.selection.track;
  }

  take(): Track | null {
    const track = this.peek();
    this.selection = null;
    return track;
  }

  clear(): void {
    this.selection = null;
  }
}

export function installTrackSelectionCapture(
  store: TrackSelectionStore,
  root: Document = document,
): () => void {
  const captureFromEvent = (event: Event) => {
    const track = findTrackFromEvent(event);
    if (track) {
      store.remember(track);
      return;
    }
    // Always clear stale selections so opening profile/settings/album menus
    // never injects "Add to party queue" for a previously clicked song.
    store.clear();

    // Fallback to MAIN-world Polymer renderer data when the clicked element is
    // inside a recognized song row without a visible watch link/attribute.
    const row = findSongRowFromEvent(event);
    if (row) {
      void readMainWorldElementVideoId(row).then((videoId) => {
        if (!videoId || store.peek()) return;
        store.remember(readTrackMetadataFromRow(row, videoId));
      });
    }
  };

  const handleContextMenu = (event: MouseEvent) => {
    captureFromEvent(event);
  };
  const handlePointerDown = (event: PointerEvent) => {
    if (!isSongMenuEvent(event)) return;
    captureFromEvent(event);
  };

  root.addEventListener("contextmenu", handleContextMenu, true);
  root.addEventListener("pointerdown", handlePointerDown, true);

  return () => {
    root.removeEventListener("contextmenu", handleContextMenu, true);
    root.removeEventListener("pointerdown", handlePointerDown, true);
  };
}
