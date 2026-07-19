/**
 * =============================================================================
 * server/server.js
 * -----------------------------------------------------------------------------
 * Express static-asset host + Colyseus multiplayer game server.
 *
 * Architecture overview:
 *   1. Express serves the public/ frontend (HTML/CSS/JS) over HTTP.
 *   2. Colyseus attaches to the same HTTP server and upgrades WebSocket
 *      connections for authoritative realtime rooms.
 *   3. A small REST helper resolves 4-character room codes → Colyseus roomIds
 *      so friends can join via short tokens without the long internal id.
 *
 * Production notes (Render free Web Service):
 *   - Listens on process.env.PORT (injected by the host).
 *   - GET /health is used for platform health checks.
 *   - SIGTERM + SIGINT trigger graceful Colyseus shutdown.
 *   - Single process: rooms are in-memory (spin-down / redeploy clears matches).
 * =============================================================================
 */

const http = require("http");
const path = require("path");
const express = require("express");
const cors = require("cors");
const { Server, matchMaker } = require("colyseus");
const { WebSocketTransport } = require("@colyseus/ws-transport");
const { SnakeRoom } = require("./SnakeRoom");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "..", "public");

// ---------------------------------------------------------------------------
// Express application — asset hosting + room-code lookup API
// ---------------------------------------------------------------------------
const app = express();
app.use(cors());
app.use(express.json());

// Platform / uptime probes (Render free tier health checks)
app.get("/health", (_req, res) => {
  res.status(200).json({
    ok: true,
    service: "snake-multiplayer",
    uptime: process.uptime(),
  });
});

// Serve the entire frontend tree (index.html, style.css, client.js)
app.use(express.static(PUBLIC_DIR));

/**
 * GET /api/rooms/:code
 * Resolve a human-friendly 4-character room token to a Colyseus roomId.
 *
 * Flow:
 *   1. Client host creates a room; server stores metadata.roomCode.
 *   2. Friend types the code → client hits this endpoint.
 *   3. We query live rooms via matchMaker and return roomId for joinById.
 *
 * This keeps room tokens short while Colyseus retains its internal ids.
 */
app.get("/api/rooms/:code", async (req, res) => {
  try {
    const code = String(req.params.code || "")
      .trim()
      .toUpperCase();

    // Room codes are exactly 4 alphanumeric characters (A–Z, 0–9).
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      return res.status(400).json({ error: "Invalid room code format." });
    }

    // matchMaker.query returns all rooms registered under this process.
    // Filter by our custom metadata.roomCode set in SnakeRoom.onCreate.
    const rooms = await matchMaker.query({ name: "snake" });
    const found = rooms.find(
      (r) => r.metadata && String(r.metadata.roomCode).toUpperCase() === code
    );

    if (!found) {
      return res.status(404).json({ error: "Room not found or already closed." });
    }

    // Locked rooms (match already started) reject joins in onAuth/onJoin;
    // still surface presence so the UI can show a clear error if full/locked.
    return res.json({
      roomId: found.roomId,
      roomCode: found.metadata.roomCode,
      clients: found.clients,
      maxClients: found.maxClients,
      locked: found.locked === true,
    });
  } catch (err) {
    console.error("[API] room lookup failed:", err);
    return res.status(500).json({ error: "Internal server error." });
  }
});

// ---------------------------------------------------------------------------
// HTTP + Colyseus bootstrap
// ---------------------------------------------------------------------------
// Note: no catch-all GET * handler — Colyseus matchmaking and static assets
// share this HTTP server; a blanket SPA rewrite would risk swallowing routes.

const httpServer = http.createServer(app);

/**
 * Colyseus Server
 * Uses the official WebSocket transport (ws) on the same port as Express.
 * Clients connect via colyseus.js to the same host (ws / wss).
 */
const gameServer = new Server({
  transport: new WebSocketTransport({
    server: httpServer,
  }),
});

/**
 * Register the "snake" room type.
 * - maxClients is overridden per-room from create options (2/3/4).
 * - filterBy is NOT used; we use metadata + /api/rooms/:code instead so the
 *   host does not need to invent the code client-side.
 */
gameServer.define("snake", SnakeRoom);

// Graceful shutdown — Render and other PaaS send SIGTERM on deploy/spin-down
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[Server] ${signal} received — shutting down…`);
  const forceTimer = setTimeout(() => {
    console.warn("[Server] Forced exit after graceful timeout.");
    process.exit(1);
  }, 10_000);
  forceTimer.unref?.();

  Promise.resolve()
    .then(() => gameServer.gracefullyShutdown())
    .then(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    })
    .catch((err) => {
      console.error("[Server] Graceful shutdown failed:", err);
      clearTimeout(forceTimer);
      process.exit(1);
    });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

httpServer.listen(PORT, HOST, () => {
  console.log("======================================================");
  console.log("  Multiplayer Voxel Snake — Colyseus + Express");
  console.log(`  HTTP / WS listening on http://${HOST}:${PORT}`);
  console.log("  Health: GET /health");
  console.log("======================================================");
});
