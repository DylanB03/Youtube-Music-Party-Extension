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

type SelectionListener = (track: Track | null) => void;

export class TrackSelectionStore {
  private selection: StoredSelection | null = null;
  private readonly listeners = new Set<SelectionListener>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = DEFAULT_SELECTION_TTL_MS,
  ) {}

  subscribe(listener: SelectionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  capture(target: EventTarget | null): Track | null {
    const track = findTrackFromTarget(target);
    if (!track) {
      this.clear();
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
    for (const listener of this.listeners) {
      listener(track);
    }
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
  readMainWorldVideoId: (element: Element) => Promise<string | null> = readMainWorldElementVideoId,
): () => void {
  let captureGeneration = 0;

  const captureFromEvent = (event: Event) => {
    const generation = ++captureGeneration;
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
      void readMainWorldVideoId(row).then((videoId) => {
        if (!videoId || generation !== captureGeneration || store.peek()) return;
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
    captureGeneration += 1;
    root.removeEventListener("contextmenu", handleContextMenu, true);
    root.removeEventListener("pointerdown", handlePointerDown, true);
  };
}
