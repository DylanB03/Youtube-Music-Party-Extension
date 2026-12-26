import { useEffect, useState, type FormEvent } from "react";
import type { PendingInvite } from "@ytm-party/shared";
import { browser } from "../../src/browser";
import type { PartyAction } from "./use-party-session";

const DISPLAY_NAME_STORAGE_KEY = "togethertune-display-name";
const MAX_DISPLAY_NAME_LENGTH = 40;

type PartySetupCardProps = {
  isPending: (actionName: string) => boolean;
  pendingInvite: PendingInvite | null;
  act: PartyAction;
  clearPendingInvite: () => Promise<boolean>;
};

export function PartySetupCard({
  isPending,
  pendingInvite,
  act,
  clearPendingInvite,
}: PartySetupCardProps) {
  const [displayName, setDisplayName] = useState("Listener");
  const [inviteCode, setInviteCode] = useState("");
  const busy = isPending("create") || isPending("join");

  useEffect(() => {
    void browser.storage.local
      .get(DISPLAY_NAME_STORAGE_KEY)
      .then((stored) => {
        const saved = stored[DISPLAY_NAME_STORAGE_KEY];
        if (typeof saved === "string" && saved.trim()) {
          setDisplayName(saved.trim().slice(0, MAX_DISPLAY_NAME_LENGTH));
        }
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (pendingInvite) setInviteCode(pendingInvite.inviteCode);
  }, [pendingInvite]);

  function persistDisplayName(name: string): void {
    const trimmed = name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH);
    if (!trimmed) return;
    void browser.storage.local
      .set({ [DISPLAY_NAME_STORAGE_KEY]: trimmed })
      .catch(() => undefined);
  }

  async function createParty(): Promise<void> {
    persistDisplayName(displayName);
    await act(
      "create",
      { type: "party.create", displayName },
      "Party created. Share the link or code when you are ready.",
    );
  }

  async function joinParty(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (inviteCode.trim().length === 0) return;
    persistDisplayName(displayName);
    const joined = await act(
      "join",
      { type: "party.join", inviteCode: inviteCode.trim(), displayName },
      "Joined the party. Playback will wait for you.",
    );
    if (joined && pendingInvite) await clearPendingInvite();
  }

  return (
    <section className="card stack setup-card" aria-labelledby="setup-heading">
      <div>
        <p className="label">Get started</p>
        <h2 className="setup-title" id="setup-heading">
          Start a listening party
        </h2>
      </div>
      {pendingInvite ? (
        <div className="prepared-invite">
          <div>
            <p className="label">Invite ready</p>
            <strong>{pendingInvite.inviteCode}</strong>
          </div>
          <button
            className="quiet compact"
            type="button"
            disabled={busy}
            onClick={() => void clearPendingInvite()}
          >
            Clear
          </button>
        </div>
      ) : null}
      <label>
        Display name
        <input
          maxLength={MAX_DISPLAY_NAME_LENGTH}
          placeholder="Your name"
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
        />
      </label>
      <button
        className="primary"
        type="button"
        disabled={busy}
        onClick={() => void createParty()}
      >
        {isPending("create") ? "Creating..." : "Create party"}
      </button>
      <form className="join-row" onSubmit={(event) => void joinParty(event)}>
        <input
          aria-label="Party invite code"
          maxLength={16}
          placeholder="Short code"
          value={inviteCode}
          onChange={(event) =>
            setInviteCode(
              event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""),
            )
          }
        />
        <button
          type="submit"
          disabled={busy || inviteCode.trim().length === 0}
        >
          {isPending("join") ? "Joining..." : "Join"}
        </button>
      </form>
      <p className="privacy-note">
        Creating or joining a party shares your display name and current playback
        and queue details with party members through our Cloudflare-hosted service.{" "}
        <a
          href="https://github.com/DylanB03/Youtube-Music-Party-Extension/blob/main/PRIVACY.md"
          target="_blank"
          rel="noreferrer"
        >
          Privacy details
        </a>
      </p>
    </section>
  );
}
