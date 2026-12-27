import crypto from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { verifyAccessToken } from "../services/session.service.js";
import { prisma } from "./prisma.js";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const PING_INTERVAL_MS = 30_000;
const MAX_FRAME_BYTES = 16 * 1024;

type Client = {
  socket: Duplex;
  userId: string | null;
  isAdmin: boolean;
  alive: boolean;
  send: (event: string, data: unknown) => void;
  close: () => void;
};

const clients = new Set<Client>();

function encodeTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf8");
  const len = data.length;
  if (len < 126) {
    const frame = Buffer.allocUnsafe(2 + len);
    frame[0] = 0x81; // FIN + text opcode
    frame[1] = len;
    data.copy(frame, 2);
    return frame;
  }
  if (len < 65_536) {
    const frame = Buffer.allocUnsafe(4 + len);
    frame[0] = 0x81;
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
    data.copy(frame, 4);
    return frame;
  }
  const frame = Buffer.allocUnsafe(10 + len);
  frame[0] = 0x81;
  frame[1] = 127;
  frame.writeBigUInt64BE(BigInt(len), 2);
  data.copy(frame, 10);
  return frame;
}

function encodeControlFrame(opcode: number): Buffer {
  return Buffer.from([0x80 | opcode, 0x00]);
}

function rejectUpgrade(socket: Duplex, status: number, message: string) {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // Socket may already be destroyed.
  }
  socket.destroy();
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const q = url.searchParams.get("token")?.trim();
  if (q) return q;
  const auth = req.headers.authorization ?? "";
  const match = /^Bearer (\S+)$/i.exec(auth);
  return match?.[1] ?? null;
}

async function verifyAdminToken(token: string): Promise<boolean> {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const session = await prisma.adminSession.findUnique({
    where: { tokenHash },
    select: { expiresAt: true },
  });
  return Boolean(session && session.expiresAt > new Date());
}

/**
 * Attaches a lightweight RFC 6455 WebSocket server to the HTTP server.
 * - `/ws` — public/student channel (optional `?token=<accessToken>` for private events)
 * - `/ws/admin` — admin channel (requires valid `?token=<adminToken>`)
 */
export function attachWebSocketServer(server: Server) {
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.close();
        continue;
      }
      client.alive = false;
      try {
        client.socket.write(encodeControlFrame(0x9)); // ping
      } catch {
        client.close();
      }
    }
  }, PING_INTERVAL_MS);
  heartbeat.unref();

  server.on("upgrade", async (req, socket, _head) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const isAdminPath = url.pathname === "/ws/admin";
      const isStudentPath = url.pathname === "/ws";
      if (!isAdminPath && !isStudentPath) return rejectUpgrade(socket, 404, "Not Found");

      const key = req.headers["sec-websocket-key"];
      const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
      if (upgrade !== "websocket" || typeof key !== "string" || !key) {
        return rejectUpgrade(socket, 400, "Bad Request");
      }

      const token = extractToken(req, url);
      let userId: string | null = null;
      let isAdmin = false;

      if (isAdminPath) {
        if (!token || !(await verifyAdminToken(token))) {
          return rejectUpgrade(socket, 401, "Unauthorized");
        }
        isAdmin = true;
      } else if (token) {
        try {
          userId = await verifyAccessToken(token);
        } catch {
          return rejectUpgrade(socket, 401, "Unauthorized");
        }
      }

      const accept = crypto.createHash("sha1").update(`${key}${GUID}`).digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );

      const client: Client = {
        socket,
        userId,
        isAdmin,
        alive: true,
        send(event, data) {
          if (socket.destroyed || !socket.writable) return;
          try {
            socket.write(encodeTextFrame(JSON.stringify({ event, data, ts: Date.now() })));
          } catch {
            client.close();
          }
        },
        close() {
          clients.delete(client);
          try {
            if (!socket.destroyed) {
              socket.write(encodeControlFrame(0x8));
              socket.end();
            }
          } catch {
            socket.destroy();
          }
        },
      };

      clients.add(client);
      client.send("connected", { channel: isAdmin ? "admin" : userId ? "student" : "public" });

      socket.on("data", (chunk: Buffer) => {
        if (chunk.length > MAX_FRAME_BYTES || chunk.length < 2) return;
        const opcode = chunk[0]! & 0x0f;
        client.alive = true;
        if (opcode === 0x8) return client.close(); // close
        if (opcode === 0x9) {
          try {
            socket.write(encodeControlFrame(0xa)); // pong
          } catch {
            client.close();
          }
        }
      });

      socket.on("error", () => client.close());
      socket.on("close", () => clients.delete(client));
    } catch (error) {
      console.error("WebSocket upgrade failed:", error);
      rejectUpgrade(socket, 500, "Internal Server Error");
    }
  });

  return () => {
    clearInterval(heartbeat);
    for (const client of clients) client.close();
  };
}

export function broadcastEvent(event: string, data: unknown) {
  for (const client of clients) client.send(event, data);
}

export function sendToUser(userId: string, event: string, data: unknown) {
  for (const client of clients) {
    if (client.userId === userId) client.send(event, data);
  }
}

export function sendToAdmins(event: string, data: unknown) {
  for (const client of clients) {
    if (client.isAdmin) client.send(event, data);
  }
}

export const connectedClientCount = () => clients.size;
