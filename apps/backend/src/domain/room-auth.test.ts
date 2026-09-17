import { describe, expect, it } from "vitest";
import { consumeConnectionTicket, createRoomAuth, issueConnectionTicket, removeOrphanedParticipantTokens } from "./room-auth";
import type { ParticipantState } from "@ytm-party/shared";

const guest: ParticipantState = {
  participantId: "guest", displayName: "Guest", role: "guest", syncStatus: "in_sync",
  connectedAtMs: 0, lastSeenAtMs: 0,
};

describe("participant ticket lifecycle", () => {
  it("revokes pending tickets when retention removes a participant, preserving others", () => {
    const auth = createRoomAuth("guest", "synthetic");
    auth.participantTokens.host = "synthetic-host";
    const stale = issueConnectionTicket(auth, guest, 295_000, 30_000);
    const active = issueConnectionTicket(auth, { ...guest, participantId: "host" }, 295_000, 30_000);
    removeOrphanedParticipantTokens(auth, new Set(["host"]));
    expect(consumeConnectionTicket(auth, stale.ticket, 300_000)).toBeNull();
    expect(consumeConnectionTicket(auth, active.ticket, 300_000)?.participantId).toBe("host");
  });

  it("rejects a legacy orphaned ticket even before the next cleanup", () => {
    const auth = createRoomAuth("guest", "synthetic");
    const { ticket } = issueConnectionTicket(auth, guest, 0, 30_000);
    delete auth.participantTokens.guest;
    expect(consumeConnectionTicket(auth, ticket, 1)).toBeNull();
    expect(auth.connectionTickets[ticket]).toBeUndefined();
  });

  it("allows an active participant before expiry, once only", () => {
    const auth = createRoomAuth("guest", "synthetic");
    const { ticket } = issueConnectionTicket(auth, guest, 0, 30_000);
    expect(consumeConnectionTicket(auth, ticket, 29_999)?.participantId).toBe("guest");
    expect(consumeConnectionTicket(auth, ticket, 29_999)).toBeNull();
  });

  it("rejects a ticket at its expiration boundary", () => {
    const auth = createRoomAuth("guest", "synthetic");
    const { ticket } = issueConnectionTicket(auth, guest, 0, 30_000);
    expect(consumeConnectionTicket(auth, ticket, 30_000)).toBeNull();
  });
});
