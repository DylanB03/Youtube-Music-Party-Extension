import { expect, test } from "@playwright/test";
import type { ConnectionTicketResponse, CreateRoomResponse } from "../../packages/shared/src/index";
import { API_BASE_URL } from "./support/party-test-client";

test("closes and reconnects authenticated room WebSockets cleanly", async ({ page, request }) => {
  const created = await request.post(`${API_BASE_URL}/rooms`, {
    data: { displayName: "Transport test host" },
  });
  expect(created.status()).toBe(201);
  const credentials = await created.json() as CreateRoomResponse;
  const headers = { Authorization: `Bearer ${credentials.participantToken}` };
  const data = { participantId: credentials.participantId };

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const issued = await request.post(`${API_BASE_URL}/rooms/${credentials.roomId}/tickets`, {
        headers, data,
      });
      expect(issued.status()).toBe(201);
      const { ticket } = await issued.json() as ConnectionTicketResponse;
      const url = new URL(`/rooms/${credentials.roomId}/connect`, API_BASE_URL);
      url.protocol = "ws:";
      url.searchParams.set("ticket", ticket);

      const result = await page.evaluate(
        ({ socketUrl, subprotocols }) =>
          new Promise<{
            code: number;
            clean: boolean;
            receivedSnapshot: boolean;
            protocol: string;
          }>((resolve, reject) => {
            const socket = subprotocols
              ? new WebSocket(socketUrl, subprotocols)
              : new WebSocket(socketUrl);
            let receivedSnapshot = false;
            const timeout = setTimeout(
              () => reject(new Error("Room close handshake timed out")),
              5_000,
            );
            socket.addEventListener("message", (event) => {
              if (
                receivedSnapshot ||
                JSON.parse(String(event.data)).type !== "room.snapshot"
              ) {
                return;
              }
              receivedSnapshot = true;
              socket.close(1000, "Transport test reconnect");
            });
            socket.addEventListener("close", (event) => {
              clearTimeout(timeout);
              resolve({
                code: event.code,
                clean: event.wasClean,
                receivedSnapshot,
                protocol: socket.protocol,
              });
            });
            socket.addEventListener("error", () => {
              clearTimeout(timeout);
              reject(new Error("Room WebSocket failed"));
            });
          }),
        attempt === 0
          ? {
              socketUrl: new URL(
                `/rooms/${credentials.roomId}/connect`,
                API_BASE_URL,
              )
                .href.replace(/^http:/, "ws:"),
              subprotocols: ["togethertune.v2", `ticket.${ticket}`],
            }
          : { socketUrl: url.href, subprotocols: null },
      );

      expect(result).toEqual({
        code: 1000,
        clean: true,
        receivedSnapshot: true,
        protocol: attempt === 0 ? "togethertune.v2" : "",
      });
    }
  } finally {
    const left = await request.post(`${API_BASE_URL}/rooms/${credentials.roomId}/leave`, {
      headers, data,
    });
    expect(left.ok()).toBe(true);
  }
});
