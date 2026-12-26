import type {
  ConnectionTicketResponse,
  ParticipantState,
  ServerMessage,
} from "@ytm-party/shared";
import { generateToken } from "../lib/ids";
import type { RoomAuth } from "../types";

type ConnectionTicket = RoomAuth["connectionTickets"][string];
type OperationResult = Extract<ServerMessage, { type: "operation.result" }>;

export function createRoomAuth(
  participantId: string,
  participantToken: string,
): RoomAuth {
  return {
    participantTokens: {
      [participantId]: participantToken,
    },
    connectionTickets: {},
    operationResults: {},
  };
}

export function issueConnectionTicket(
  auth: RoomAuth,
  participant: ParticipantState,
  nowMs: number,
  ttlMs: number,
): ConnectionTicketResponse {
  removeExpiredTickets(auth, nowMs);
  const ticket = generateToken();
  const expiresAtMs = nowMs + ttlMs;
  auth.connectionTickets[ticket] = {
    participantId: participant.participantId,
    displayName: participant.displayName,
    expiresAtMs,
  };
  return { ticket, expiresAtMs };
}

export function consumeConnectionTicket(
  auth: RoomAuth,
  ticket: string,
  nowMs: number,
): ConnectionTicket | null {
  if (!ticket) return null;
  const details = auth.connectionTickets[ticket];
  delete auth.connectionTickets[ticket];
  if (!details || details.expiresAtMs <= nowMs || !auth.participantTokens[details.participantId]) {
    return null;
  }
  return details;
}

export function operationResultKey(
  participantId: string,
  operationId: string,
): string {
  return `${participantId}:${operationId}`;
}

export function getOperationResult(
  auth: RoomAuth,
  participantId: string,
  operationId: string,
): OperationResult | undefined {
  return auth.operationResults[operationResultKey(participantId, operationId)];
}

export function rememberOperationResult(
  auth: RoomAuth,
  participantId: string,
  result: OperationResult,
  maximumResults = 256,
): void {
  const key = operationResultKey(participantId, result.operationId);
  auth.operationResults[key] = result;
  const keys = Object.keys(auth.operationResults);
  const excessCount = keys.length - maximumResults;
  if (excessCount <= 0) return;
  for (const staleKey of keys.slice(0, excessCount)) {
    delete auth.operationResults[staleKey];
  }
}

export function removeOrphanedParticipantTokens(
  auth: RoomAuth,
  activeParticipantIds: Set<string>,
): void {
  for (const participantId of Object.keys(auth.participantTokens)) {
    if (!activeParticipantIds.has(participantId)) {
      removeParticipantAuth(auth, participantId);
    }
  }
  for (const [ticket, details] of Object.entries(auth.connectionTickets)) {
    if (!activeParticipantIds.has(details.participantId)) {
      delete auth.connectionTickets[ticket];
    }
  }
}

export function removeParticipantAuth(auth: RoomAuth, participantId: string): void {
  delete auth.participantTokens[participantId];
  for (const [ticket, details] of Object.entries(auth.connectionTickets)) {
    if (details.participantId === participantId) {
      delete auth.connectionTickets[ticket];
    }
  }
}

function removeExpiredTickets(auth: RoomAuth, nowMs: number): void {
  for (const [ticket, details] of Object.entries(auth.connectionTickets)) {
    if (details.expiresAtMs <= nowMs) delete auth.connectionTickets[ticket];
  }
}
