// Signals cannot cross Chrome's message boundary. IDs scope cancellation to
// one command, so a late cancel cannot stop playback from a newer session.
const active = new Map<string, AbortController>();
const cancelled = new Map<string, number>();

export function cancelPlaybackCommand(commandId: string): void {
  cancelled.set(commandId, Date.now());
  if (cancelled.size > 128) cancelled.delete(cancelled.keys().next().value!);
  active.get(commandId)?.abort();
}

export async function runPlaybackCommand<T>(
  commandId: string | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const id = commandId ?? crypto.randomUUID();
  for (const [key, timestamp] of cancelled) {
    if (Date.now() - timestamp > 60_000) cancelled.delete(key);
  }
  if (cancelled.has(id)) throw new DOMException("Playback cancelled", "AbortError");
  // Also cover a replaced background worker whose earlier command is still
  // waiting in this content script. Only the newest media command owns it.
  for (const controller of active.values()) controller.abort();
  const controller = new AbortController();
  active.set(id, controller);
  try {
    return await run(controller.signal);
  } finally {
    if (active.get(id) === controller) active.delete(id);
  }
}
