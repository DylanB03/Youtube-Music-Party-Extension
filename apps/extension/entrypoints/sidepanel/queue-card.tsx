import { useState, type DragEvent, type KeyboardEvent } from "react";
import type { PartyRoomState } from "@ytm-party/shared";
import { reorderQueueItemIds } from "./queue-order";
import type { PartyAction } from "./use-party-session";

type QueueCardProps = {
  state: PartyRoomState | null;
  currentParticipantId: string | null;
  isHost: boolean;
  canReorder: boolean;
  canRemoveAny: boolean;
  isPending: (actionName: string) => boolean;
  act: PartyAction;
};

export function QueueCard({
  state,
  currentParticipantId,
  isHost,
  canReorder,
  canRemoveAny,
  isPending,
  act,
}: QueueCardProps) {
  const [draggedItemId, setDraggedItemId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  const reordering = isPending("queue-reorder") || isPending("queue-clear");

  const participantNames = new Map(
    (state?.participants ?? []).map((p) => [p.participantId, p.displayName]),
  );

  async function moveQueueItem(
    movedItemId: string,
    targetItemId: string,
  ): Promise<void> {
    if (!state) return;
    const ids = reorderQueueItemIds(state.queue, movedItemId, targetItemId);
    if (!ids) return;
    await act(
      "queue-reorder",
      { type: "party.queueReorder", queueItemIds: ids },
      "Queue order updated.",
    );
  }

  function beginDrag(event: DragEvent<HTMLButtonElement>, itemId: string): void {
    setDraggedItemId(itemId);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", itemId);
  }

  function allowDrop(event: DragEvent<HTMLLIElement>, itemId: string): void {
    if (!canReorder || reordering || draggedItemId === itemId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropTargetId(itemId);
  }

  function handleDragLeave(itemId: string): void {
    setDropTargetId((current) => (current === itemId ? null : current));
  }

  function finishDrop(event: DragEvent<HTMLLIElement>, targetItemId: string): void {
    event.preventDefault();
    const movedItemId = draggedItemId ?? event.dataTransfer.getData("text/plain");
    setDraggedItemId(null);
    setDropTargetId(null);
    if (!movedItemId) return;
    void moveQueueItem(movedItemId, targetItemId);
  }

  function clearDragState(): void {
    setDraggedItemId(null);
    setDropTargetId(null);
  }

  function moveWithKeyboard(
    event: KeyboardEvent<HTMLButtonElement>,
    itemId: string,
    index: number,
  ): void {
    if (!state || !canReorder || reordering) return;
    const targetIndex =
      event.key === "ArrowUp"
        ? index - 1
        : event.key === "ArrowDown"
          ? index + 1
          : -1;
    const targetItem = state.queue[targetIndex];
    if (!targetItem) return;
    event.preventDefault();
    void moveQueueItem(itemId, targetItem.id);
  }

  return (
    <section className="card section-card" aria-labelledby="queue-heading">
      <div className="section-heading">
        <div className="section-heading-group">
          <h2 className="section-title" id="queue-heading">
            Queue
          </h2>
          {state?.queue.length ? (
            <span className="count-badge">{state.queue.length}</span>
          ) : null}
        </div>
        {isHost && state?.queue.length ? (
          <button
            className="quiet compact"
            type="button"
            disabled={isPending("queue-clear")}
            onClick={() =>
              void act("queue-clear", { type: "party.queueClear" }, "Queue cleared.")
            }
          >
            {isPending("queue-clear") ? "Clearing..." : "Clear"}
          </button>
        ) : null}
      </div>
      {state?.queue.length ? (
        <ol className="queue">
          {state.queue.map((item, index) => {
            const addedBy = participantNames.get(item.addedByParticipantId);
            const canRemoveItem =
              canRemoveAny ||
              (currentParticipantId !== null &&
                item.addedByParticipantId === currentParticipantId);
            const removeActionKey = `queue-remove:${item.id}`;
            return (
              <li
                key={item.id}
                className={`${draggedItemId === item.id ? "dragging" : ""} ${
                  dropTargetId === item.id ? "drop-target" : ""
                }`}
                onDragOver={(event) => allowDrop(event, item.id)}
                onDragLeave={() => handleDragLeave(item.id)}
                onDrop={(event) => finishDrop(event, item.id)}
              >
                <div className="queue-item-main">
                  {canReorder ? (
                    <button
                      className="drag-handle"
                      type="button"
                      draggable={!reordering}
                      disabled={reordering}
                      title="Drag to reorder; use arrow keys for keyboard reordering"
                      aria-label={`Reorder ${item.track.title ?? item.track.videoId}`}
                      onDragStart={(event) => beginDrag(event, item.id)}
                      onDragEnd={clearDragState}
                      onKeyDown={(event) => moveWithKeyboard(event, item.id, index)}
                    >
                      <svg aria-hidden="true" viewBox="0 0 12 18">
                        <circle cx="3" cy="3" r="1.3" />
                        <circle cx="9" cy="3" r="1.3" />
                        <circle cx="3" cy="9" r="1.3" />
                        <circle cx="9" cy="9" r="1.3" />
                        <circle cx="3" cy="15" r="1.3" />
                        <circle cx="9" cy="15" r="1.3" />
                      </svg>
                    </button>
                  ) : null}
                  <span className="queue-artwork" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M15 4.5v10.1a3.5 3.5 0 1 1-1.5-2.87V7.15l-6 1.42v8.03A3.5 3.5 0 1 1 6 13.73V7.38l9-2.13V4.5Z" />
                    </svg>
                    <img
                      key={item.track.videoId}
                      src={
                        item.track.thumbnailUrl ??
                        youtubeThumbnailUrl(item.track.videoId)
                      }
                      alt=""
                      loading="lazy"
                      decoding="async"
                      onError={(event) => {
                        const fallbackUrl = youtubeThumbnailUrl(item.track.videoId);
                        if (event.currentTarget.src !== fallbackUrl) {
                          event.currentTarget.src = fallbackUrl;
                        } else {
                          event.currentTarget.hidden = true;
                        }
                      }}
                    />
                  </span>
                  <span className="queue-track">
                    <span className="queue-track-title">
                      {item.track.title ?? item.track.videoId}
                    </span>
                    <small className="queue-track-artist">
                      {[item.track.artist, addedBy ? `Added by ${addedBy}` : null]
                        .filter(Boolean)
                        .join(" · ") || item.track.videoId}
                    </small>
                  </span>
                </div>
                {canRemoveItem ? (
                  <div className="queue-actions">
                    <button
                      className="icon-button danger"
                      type="button"
                      disabled={isPending(removeActionKey)}
                      aria-label={`Remove ${item.track.title ?? item.track.videoId} from queue`}
                      title={
                        isPending(removeActionKey)
                          ? "Removing..."
                          : "Remove from queue"
                      }
                      onClick={() =>
                        void act(
                          removeActionKey,
                          { type: "party.queueRemove", queueItemId: item.id },
                          "Song removed from the queue.",
                        )
                      }
                    >
                      <svg aria-hidden="true" viewBox="0 0 24 24">
                        <path d="M9 3.75A1.75 1.75 0 0 1 10.75 2h2.5A1.75 1.75 0 0 1 15 3.75V5h4.25a.75.75 0 0 1 0 1.5h-.8l-.74 12.2A3.5 3.5 0 0 1 14.22 22H9.78a3.5 3.5 0 0 1-3.49-3.3L5.55 6.5h-.8a.75.75 0 0 1 0-1.5H9V3.75Zm1.5 0V5h3V3.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25Zm-3.44 2.75.73 12.1a2 2 0 0 0 2 1.9h4.42a2 2 0 0 0 2-1.9l.73-12.1H7.06ZM10.25 9a.75.75 0 0 1 .75.75v7a.75.75 0 0 1-1.5 0v-7a.75.75 0 0 1 .75-.75Zm3.5 0a.75.75 0 0 1 .75.75v7a.75.75 0 0 1-1.5 0v-7a.75.75 0 0 1 .75-.75Z" />
                      </svg>
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="muted">
          Open a YouTube Music song menu and choose Add to party queue.
        </p>
      )}
    </section>
  );
}

function youtubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg`;
}
