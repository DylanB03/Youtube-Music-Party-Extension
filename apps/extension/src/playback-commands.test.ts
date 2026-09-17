import { describe, expect, it, vi } from "vitest";
import { cancelPlaybackCommand, runPlaybackCommand } from "./playback-commands";

describe("content playback cancellation", () => {
  it("honors cancellation delivered before application", async () => {
    const id = crypto.randomUUID();
    const run = vi.fn();
    cancelPlaybackCommand(id);
    await expect(runPlaybackCommand(id, run)).rejects.toMatchObject({ name: "AbortError" });
    expect(run).not.toHaveBeenCalled();
  });

  it("does not let late cancellation affect the next command", async () => {
    const oldId = crypto.randomUUID();
    await runPlaybackCommand(oldId, async () => {});
    await runPlaybackCommand(crypto.randomUUID(), async (signal) => {
      cancelPlaybackCommand(oldId);
      expect(signal.aborted).toBe(false);
    });
  });

  it("supersedes an orphaned command after worker replacement", async () => {
    const old = runPlaybackCommand(crypto.randomUUID(), (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const rejected = expect(old).rejects.toMatchObject({ name: "AbortError" });
    await runPlaybackCommand(crypto.randomUUID(), async (signal) => { expect(signal.aborted).toBe(false); });
    await rejected;
  });
});
