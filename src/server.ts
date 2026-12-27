import http from "node:http";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { prisma } from "./lib/prisma.js";
import { attachWebSocketServer } from "./lib/ws.js";

const server = http.createServer(app);
const closeWebSockets = attachWebSocketServer(server);

// Production timeouts to protect against slowloris / hanging keep-alive connections behind proxies.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(env.PORT, () => {
  console.log(`API + WebSocket listening on http://localhost:${env.PORT} (ws: /ws, /ws/admin)`);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}. Shutting down gracefully...`);

  const forceTimer = setTimeout(() => {
    console.error("Forced shutdown after 10s timeout");
    process.exit(1);
  }, 10_000);
  forceTimer.unref();

  closeWebSockets();
  server.close(async () => {
    await prisma.$disconnect().catch(() => {});
    clearTimeout(forceTimer);
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ level: "error", event: "unhandledRejection", ts: new Date().toISOString(), reason: String(reason) }));
});

process.on("uncaughtException", (error) => {
  console.error(JSON.stringify({ level: "fatal", event: "uncaughtException", ts: new Date().toISOString(), message: error.message, stack: error.stack }));
  shutdown("uncaughtException");
});
