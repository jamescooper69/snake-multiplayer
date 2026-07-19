/**
 * =============================================================================
 * server/SnakeRoom.js
 * -----------------------------------------------------------------------------
 * Authoritative Colyseus room: schemas, match lifecycle, collision loop,
 * food state-machine, input security, and room-code generation.
 *
 * EVERY gameplay mutation lives here. Clients only:
 *   - send direction intents ("move")
 *   - render interpolated snapshots of this Schema state
 *
 * That single-source-of-truth design eliminates most desync / speed hacks:
 * a client cannot grow itself, spawn food, or teleport by forging packets.
 * =============================================================================
 */

const { Room } = require("colyseus");
const {
  Schema,
  MapSchema,
  ArraySchema,
  defineTypes,
} = require("@colyseus/schema");

// ---------------------------------------------------------------------------
// Grid & timing constants (shared conceptual contract with client renderer)
// ---------------------------------------------------------------------------
const GRID_W = 40;
const GRID_H = 40;
/** Initial engine tick — snakes move once every BASE_TICK_MS while short. */
const BASE_TICK_MS = 130;
/** Floor tick rate so the game never becomes unplayably fast. */
const MIN_TICK_MS = 55;
/** How many ms to shave off the global tick per extra body segment (avg). */
const TICK_SCALE_PER_SEGMENT = 2.5;
/** Lobby → match countdown duration in whole seconds. */
const COUNTDOWN_SECONDS = 3;
/** Vibrant fallback palette when a player picks an illegal near-black color. */
const FALLBACK_COLORS = [
  "#39FF14", // Neon Green
  "#FF6B00", // Bright Orange
  "#00E5FF", // Cyan
  "#FF1493", // Hot Pink
  "#FFD600", // Electric Yellow
  "#B388FF", // Soft Violet
];

// Opposite direction map — used by the suicide-prevention interceptor
const OPPOSITE = {
  UP: "DOWN",
  DOWN: "UP",
  LEFT: "RIGHT",
  RIGHT: "LEFT",
};

const VALID_DIRS = new Set(["UP", "DOWN", "LEFT", "RIGHT"]);

// ===========================================================================
// Schema definitions (synchronized automatically by Colyseus binary protocol)
// ===========================================================================

/**
 * Single grid cell occupied by a snake body piece.
 * Array order: index 0 = HEAD, last index = TAIL tip.
 */
class Segment extends Schema {
  constructor(x = 0, y = 0) {
    super();
    this.x = x;
    this.y = y;
  }
}
defineTypes(Segment, {
  x: "number",
  y: "number",
});

/**
 * One food pellet on the board.
 * isBonus=true → double length + double score; client pulses the render.
 */
class Food extends Schema {
  constructor(id = "", x = 0, y = 0, isBonus = false) {
    super();
    this.id = id;
    this.x = x;
    this.y = y;
    this.isBonus = isBonus;
  }
}
defineTypes(Food, {
  id: "string",
  x: "number",
  y: "number",
  isBonus: "boolean",
});

/**
 * Per-player authoritative record.
 * direction  = currently committed movement heading (after last tick)
 * nextDir    = buffered intent for the NEXT tick (1-deep input queue)
 * alive      = false freezes movement; corpse remains for visual clarity
 */
class Player extends Schema {
  constructor() {
    super();
    this.sessionId = "";
    this.username = "Player";
    this.color = "#39FF14";
    this.direction = "RIGHT";
    this.nextDir = "RIGHT";
    this.score = 0;
    this.alive = true;
    this.body = new ArraySchema();
  }
}
defineTypes(Player, {
  sessionId: "string",
  username: "string",
  color: "string",
  direction: "string",
  nextDir: "string",
  score: "number",
  alive: "boolean",
  body: [Segment],
});

/**
 * Root room state — mirrored to every connected client each patch.
 *
 * phase:
 *   "lobby"     → waiting for maxPlayers occupants
 *   "countdown" → locked room, 3-2-1-GO overlay, no movement
 *   "playing"   → simulation ticks running
 *   "finished"  → one (or zero) survivors; room can idle / reconnect UI
 *
 * foodCycleState: 1 = Normal, 2 = Bonus Surge, 3 = Chaotic Extra
 * foodCycleCounter: consumes tracked inside the active cycle state
 */
class GameState extends Schema {
  constructor() {
    super();
    this.players = new MapSchema();
    this.foods = new ArraySchema();
    this.phase = "lobby";
    this.countdown = 0;
    this.maxPlayers = 2;
    this.roomCode = "";
    this.lastDeathMessage = "";
    this.foodCycleState = 1;
    this.foodCycleCounter = 0;
    this.gridW = GRID_W;
    this.gridH = GRID_H;
    this.tickMs = BASE_TICK_MS;
    this.winnerName = "";
  }
}
defineTypes(GameState, {
  players: { map: Player },
  foods: [Food],
  phase: "string",
  countdown: "number",
  maxPlayers: "number",
  roomCode: "string",
  lastDeathMessage: "string",
  foodCycleState: "number",
  foodCycleCounter: "number",
  gridW: "number",
  gridH: "number",
  tickMs: "number",
  winnerName: "string",
});

// ===========================================================================
// Utility helpers (pure functions — no room side effects)
// ===========================================================================

/**
 * Generate a 4-character alphanumeric room token (A–Z, 0–9).
 * Collision probability is low for casual lobbies; onCreate re-rolls if needed
 * is intentionally left simple (single-process uniqueness is best-effort).
 */
function generateRoomCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // skip ambiguous 0/O/1/I
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return code;
}

/**
 * Visibility Restriction Algorithm
 * Rejects near-black / dark-gray profiles (#000000–#222222 and low luminance)
 * and any non-hex / alpha-style strings. Returns a safe vibrant fallback.
 */
function sanitizeColor(input) {
  if (typeof input !== "string") {
    return randomFallbackColor();
  }
  let hex = input.trim();
  // Strip alpha channel if user pasted #RRGGBBAA
  if (/^#?[0-9a-fA-F]{8}$/.test(hex)) {
    hex = hex.slice(0, hex.startsWith("#") ? 7 : 6);
  }
  if (!hex.startsWith("#")) hex = `#${hex}`;
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return randomFallbackColor();
  }

  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);

  // Explicit dark-gray / near-black band (#000000 → #222222 on all channels)
  if (r <= 0x22 && g <= 0x22 && b <= 0x22) {
    return randomFallbackColor();
  }

  // Relative luminance gate — keeps snakes readable on the neutral grid
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  if (luminance < 45) {
    return randomFallbackColor();
  }

  return hex.toUpperCase();
}

function randomFallbackColor() {
  return FALLBACK_COLORS[Math.floor(Math.random() * FALLBACK_COLORS.length)];
}

function clampName(name) {
  const cleaned = String(name || "Player")
    .replace(/[^\w\s\-_.]/g, "")
    .trim()
    .slice(0, 16);
  return cleaned.length ? cleaned : "Player";
}

// ===========================================================================
// SnakeRoom — Colyseus Room implementation
// ===========================================================================

class SnakeRoom extends Room {
  /**
   * onCreate — host opens a lobby.
   * options.maxPlayers ∈ {2,3,4}
   * options.username / options.color applied when host joins (onJoin).
   */
  onCreate(options = {}) {
    this.setState(new GameState());

    // Cap lobby size from the host dropdown (default 2)
    const mp = parseInt(options.maxPlayers, 10);
    this.state.maxPlayers = [2, 3, 4].includes(mp) ? mp : 2;
    this.maxClients = this.state.maxPlayers;

    // Human-shareable 4-char token + metadata for the REST lookup API
    this.state.roomCode = generateRoomCode();
    this.setMetadata({
      roomCode: this.state.roomCode,
      maxPlayers: this.state.maxPlayers,
    });

    // Allow reconnection window (brief disconnects during Wi-Fi blips)
    this.autoDispose = true;

    // Pending profile bags keyed by sessionId until onJoin finishes
    this._joinOptions = new Map();

    // Simulation handle — only active during phase === "playing"
    this._tickInterval = null;
    this._countdownTimer = null;

    // Food id sequence (string ids stay schema-friendly)
    this._foodSeq = 0;

    // Ephemeral per-tick move buffers (NOT part of Schema — avoids patch noise)
    // sessionId → { x, y }
    this._pendingMoves = new Map();

    // ------------------------------------------------------------------
    // Client → server messages
    // ------------------------------------------------------------------

    /**
     * "move" — direction intent from WASD / Arrow keys.
     * Server-authoritative suicide interceptor drops 180° reversals.
     * During lobby/countdown/finished, inputs are ignored entirely.
     */
    this.onMessage("move", (client, message) => {
      if (this.state.phase !== "playing") return;

      const player = this.state.players.get(client.sessionId);
      if (!player || !player.alive) return;

      const dir = String(message || "").toUpperCase();
      if (!VALID_DIRS.has(dir)) return;

      // Suicide Prevention Interceptor:
      // Compare against the *committed* direction (player.direction), not only
      // nextDir, so a buffered turn cannot be cancelled into a 180 reverse.
      // Example: moving UP → DOWN is dropped; LEFT/RIGHT remain valid.
      if (OPPOSITE[player.direction] === dir) {
        return; // hard drop — never queue a reverse
      }

      // One-deep buffer: last legal intent before the next tick wins
      player.nextDir = dir;
    });

    /**
     * "ready_ping" — optional latency heartbeat (reserved for future RTT UI).
     * Echoes server time so the client can estimate offset if desired.
     */
    this.onMessage("ready_ping", (client) => {
      client.send("ready_pong", { t: Date.now() });
    });

    console.log(
      `[SnakeRoom] created code=${this.state.roomCode} max=${this.state.maxPlayers}`
    );
  }

  /**
   * onAuth — reject joiners once the match is locked (countdown/playing).
   */
  onAuth(client, options) {
    if (this.state.phase !== "lobby") {
      throw new Error("Match already started — room is locked.");
    }
    if (this.clients.length >= this.maxClients) {
      throw new Error("Room is full.");
    }
    // Stash options for onJoin (Colyseus passes options again, but stash is safe)
    this._joinOptions.set(client.sessionId, options || {});
    return true;
  }

  /**
   * onJoin — register player schema, assign spawn corner, maybe start match.
   */
  onJoin(client, options = {}) {
    const opts = Object.assign(
      {},
      this._joinOptions.get(client.sessionId) || {},
      options || {}
    );
    this._joinOptions.delete(client.sessionId);

    const player = new Player();
    player.sessionId = client.sessionId;
    player.username = clampName(opts.username);
    player.color = sanitizeColor(opts.color);
    player.score = 0;
    player.alive = true;

    // Spawn orientation + body of exactly two blocks (head + tail)
    this._spawnPlayerBody(player, this.state.players.size);

    this.state.players.set(client.sessionId, player);

    console.log(
      `[SnakeRoom ${this.state.roomCode}] join ${player.username} ` +
        `(${this.state.players.size}/${this.state.maxPlayers})`
    );

    // Dynamic waiting state is purely reactive via Schema occupancy.
    // When the lobby hits exactly Y players → lock + countdown.
    if (
      this.state.phase === "lobby" &&
      this.state.players.size >= this.state.maxPlayers
    ) {
      this._beginCountdown();
    }
  }

  /**
   * onLeave — remove or mark dead; if lobby, just free the slot.
   */
  async onLeave(client, consented) {
    const player = this.state.players.get(client.sessionId);

    if (this.state.phase === "lobby") {
      this.state.players.delete(client.sessionId);
      console.log(
        `[SnakeRoom ${this.state.roomCode}] leave(lobby) ${client.sessionId}`
      );
      return;
    }

    // Mid-match disconnect = death for remaining simulation integrity
    if (player && player.alive) {
      player.alive = false;
      this.state.lastDeathMessage = `[${player.username}] disconnected`;
      this._checkWinCondition();
    }

    // Allow short reconnection during playing (optional)
    try {
      if (!consented) {
        await this.allowReconnection(client, 5);
      }
    } catch (_) {
      // timed out — player already marked dead
    }
  }

  onDispose() {
    this._clearTimers();
    console.log(`[SnakeRoom ${this.state.roomCode}] disposed`);
  }

  // =========================================================================
  // Match lifecycle
  // =========================================================================

  /**
   * Lock the room (no new entrants) and broadcast a universal countdown.
   * No snake may move until phase flips to "playing".
   */
  _beginCountdown() {
    this.lock(); // Colyseus: reject further matchmaking joins
    this.state.phase = "countdown";
    this.state.countdown = COUNTDOWN_SECONDS;
    this.state.lastDeathMessage = "Match starting…";

    // Broadcast explicit event for clients that want one-shot SFX hooks
    this.broadcast("match_starting", { countdown: COUNTDOWN_SECONDS });

    this._countdownTimer = setInterval(() => {
      this.state.countdown -= 1;

      if (this.state.countdown > 0) {
        this.broadcast("countdown_tick", { value: this.state.countdown });
        return;
      }

      // countdown hit 0 → flash GO then start simulation
      clearInterval(this._countdownTimer);
      this._countdownTimer = null;
      this.broadcast("countdown_go", {});
      this.state.countdown = 0;
      this._startPlaying();
    }, 1000);
  }

  /**
   * Transition into the paced simulation loop.
   * Initial tick = BASE_TICK_MS (130ms); scales down as snakes grow.
   */
  _startPlaying() {
    this.state.phase = "playing";
    this.state.foodCycleState = 1;
    this.state.foodCycleCounter = 0;
    this.state.tickMs = BASE_TICK_MS;

    // Seed Normal Loop foods: F = N - 1
    this._clearFoods();
    this._ensureFoodCount(this._aliveCount() - 1, false);

    this._armTickInterval();
    this.broadcast("match_live", {});
    console.log(`[SnakeRoom ${this.state.roomCode}] PLAYING`);
  }

  /**
   * Re-create the interval when tickMs changes so speed scaling is live.
   */
  _armTickInterval() {
    if (this._tickInterval) clearInterval(this._tickInterval);
    const ms = Math.max(MIN_TICK_MS, this.state.tickMs | 0);
    this._tickInterval = setInterval(() => this._simulationTick(), ms);
  }

  _clearTimers() {
    if (this._tickInterval) {
      clearInterval(this._tickInterval);
      this._tickInterval = null;
    }
    if (this._countdownTimer) {
      clearInterval(this._countdownTimer);
      this._countdownTimer = null;
    }
  }

  // =========================================================================
  // Spawning
  // =========================================================================

  /**
   * Place a 2-segment snake in a distinct corner / edge slot so players
   * never spawn stacked on top of each other at t=0.
   *
   * Slot layout (index 0..3):
   *   0 → top-left heading RIGHT
   *   1 → top-right heading LEFT
   *   2 → bottom-left heading RIGHT
   *   3 → bottom-right heading LEFT
   */
  _spawnPlayerBody(player, slotIndex) {
    const margin = 3;
    const slots = [
      { x: margin, y: margin, dir: "RIGHT" },
      { x: GRID_W - 1 - margin, y: margin, dir: "LEFT" },
      { x: margin, y: GRID_H - 1 - margin, dir: "RIGHT" },
      { x: GRID_W - 1 - margin, y: GRID_H - 1 - margin, dir: "LEFT" },
    ];
    const slot = slots[slotIndex % slots.length];
    player.direction = slot.dir;
    player.nextDir = slot.dir;

    // Head at slot; tail one cell opposite of heading
    const head = new Segment(slot.x, slot.y);
    let tailX = slot.x;
    let tailY = slot.y;
    if (slot.dir === "RIGHT") tailX = slot.x - 1;
    if (slot.dir === "LEFT") tailX = slot.x + 1;
    if (slot.dir === "DOWN") tailY = slot.y - 1;
    if (slot.dir === "UP") tailY = slot.y + 1;
    const tail = new Segment(tailX, tailY);

    player.body.clear();
    player.body.push(head);
    player.body.push(tail);
  }

  // =========================================================================
  // Core simulation tick (server authority)
  // =========================================================================

  _simulationTick() {
    if (this.state.phase !== "playing") return;

    this._pendingMoves.clear();
    const deaths = [];

    // 1) Compute next head cell for every living snake
    this.state.players.forEach((player, sessionId) => {
      if (!player.alive) return;

      // Commit buffered direction (already suicide-filtered on input)
      if (
        VALID_DIRS.has(player.nextDir) &&
        OPPOSITE[player.direction] !== player.nextDir
      ) {
        player.direction = player.nextDir;
      }

      const head = player.body[0];
      let nx = head.x;
      let ny = head.y;
      switch (player.direction) {
        case "UP":
          ny -= 1;
          break;
        case "DOWN":
          ny += 1;
          break;
        case "LEFT":
          nx -= 1;
          break;
        case "RIGHT":
          nx += 1;
          break;
        default:
          break;
      }

      // Wall collision
      if (nx < 0 || ny < 0 || nx >= GRID_W || ny >= GRID_H) {
        deaths.push({ sessionId, reason: "wall", killer: null });
        return;
      }

      this._pendingMoves.set(sessionId, { x: nx, y: ny });
    });

    // Build next-head map for head-on detection
    const nextHeads = new Map(); // "x,y" → [sessionId,…]
    this._pendingMoves.forEach((pos, sessionId) => {
      const key = `${pos.x},${pos.y}`;
      if (!nextHeads.has(key)) nextHeads.set(key, []);
      nextHeads.get(key).push(sessionId);
    });

    // Resolve body / head collisions against current board state
    this._pendingMoves.forEach((pos, sessionId) => {
      const player = this.state.players.get(sessionId);
      if (!player || !player.alive) return;
      const { x, y } = pos;
      const key = `${x},${y}`;

      // Two snakes aiming at the same cell → both die
      if ((nextHeads.get(key) || []).length > 1) {
        deaths.push({ sessionId, reason: "head-on", killer: null });
        return;
      }

      // Hit a solid body segment (tails are passable — classic snake rule:
      // the tail vacates as the snake advances when not growing).
      let hit = null;
      this.state.players.forEach((other, otherId) => {
        if (!other.alive || hit) return;
        for (let i = 0; i < other.body.length; i++) {
          const seg = other.body[i];
          if (seg.x === x && seg.y === y) {
            const isTail = i === other.body.length - 1;
            if (!isTail) {
              hit = otherId;
            }
            break;
          }
        }
      });

      if (hit) {
        const killer = this.state.players.get(hit);
        deaths.push({
          sessionId,
          reason: "snake",
          killer: killer ? killer.username : null,
        });
      }
    });

    // Apply deaths before movement mutation
    const deadSet = new Set(deaths.map((d) => d.sessionId));
    for (const d of deaths) {
      const p = this.state.players.get(d.sessionId);
      if (!p || !p.alive) continue;
      p.alive = false;
      this._pendingMoves.delete(d.sessionId);
      if (d.reason === "wall") {
        this.state.lastDeathMessage = `[${p.username}] hit the wall`;
      } else if (d.reason === "head-on") {
        this.state.lastDeathMessage = `[${p.username}] head-on collision`;
      } else if (d.killer) {
        this.state.lastDeathMessage = `[${p.username}] crashed into [${d.killer}]`;
      } else {
        this.state.lastDeathMessage = `[${p.username}] crashed`;
      }
      this.broadcast("death", {
        username: p.username,
        message: this.state.lastDeathMessage,
      });
    }

    // 2) Move survivors + detect food
    this._pendingMoves.forEach((pos, sessionId) => {
      const player = this.state.players.get(sessionId);
      if (!player || !player.alive || deadSet.has(sessionId)) return;

      const { x, y } = pos;

      // Food under new head?
      let ateIndex = -1;
      let ateBonus = false;
      for (let i = 0; i < this.state.foods.length; i++) {
        const f = this.state.foods[i];
        if (f.x === x && f.y === y) {
          ateIndex = i;
          ateBonus = f.isBonus === true;
          break;
        }
      }

      // Insert new head
      player.body.unshift(new Segment(x, y));

      if (ateIndex >= 0) {
        // Growth: keep tail (do not pop)
        const growBy = ateBonus ? 2 : 1; // bonus → double length segments
        // We already added 1 via unshift; add (growBy-1) extra segments by
        // duplicating the current tail position (instant length bump).
        for (let g = 1; g < growBy; g++) {
          const tail = player.body[player.body.length - 1];
          player.body.push(new Segment(tail.x, tail.y));
        }

        const scoreGain = ateBonus ? 20 : 10; // double score metrics for bonus
        player.score += scoreGain;

        // Remove consumed food from schema array
        this.state.foods.splice(ateIndex, 1);

        // Drive the modulo / cycle food state machine
        this._onFoodConsumed(ateBonus);
      } else {
        // Normal slither: drop tail
        player.body.pop();
      }
    });

    this._pendingMoves.clear();

    // 3) Speed scaling — longer average living snake → faster global tick
    this._recomputeTickRate();

    // 4) Win check
    this._checkWinCondition();
  }

  /**
   * Pace engine: start 130ms, shave time as living snakes lengthen.
   */
  _recomputeTickRate() {
    let totalLen = 0;
    let n = 0;
    this.state.players.forEach((p) => {
      if (!p.alive) return;
      totalLen += p.body.length;
      n += 1;
    });
    if (n === 0) return;
    const avg = totalLen / n;
    // avg starts at 2; each extra segment beyond 2 accelerates slightly
    const next = Math.max(
      MIN_TICK_MS,
      Math.round(BASE_TICK_MS - Math.max(0, avg - 2) * TICK_SCALE_PER_SEGMENT)
    );
    if (next !== this.state.tickMs) {
      this.state.tickMs = next;
      this._armTickInterval();
    }
  }

  _checkWinCondition() {
    const alive = [];
    this.state.players.forEach((p) => {
      if (p.alive) alive.push(p);
    });

    if (alive.length <= 1 && this.state.phase === "playing") {
      this.state.phase = "finished";
      this._clearTimers();
      if (alive.length === 1) {
        this.state.winnerName = alive[0].username;
        this.state.lastDeathMessage = `[${alive[0].username}] wins!`;
      } else {
        this.state.winnerName = "";
        this.state.lastDeathMessage = "Draw — no survivors";
      }
      this.broadcast("match_over", {
        winner: this.state.winnerName,
        message: this.state.lastDeathMessage,
      });
    }
  }

  _aliveCount() {
    let n = 0;
    this.state.players.forEach((p) => {
      if (p.alive) n += 1;
    });
    // During early playing, all joined players count for food formula N
    // Spec: F based on active player count N — use currently alive.
    // Floor at 1 to avoid negative food when everyone dies mid-frame.
    return Math.max(n, 1);
  }

  /**
   * Occupancy helper (reserved for future predictive collision).
   */
  _buildOccupancyMap() {
    const map = new Map();
    this.state.players.forEach((p, id) => {
      if (!p.alive) return;
      for (let i = 0; i < p.body.length; i++) {
        const s = p.body[i];
        map.set(`${s.x},${s.y}`, { id, index: i });
      }
    });
    return map;
  }

  // =========================================================================
  // Food State Cycle Algorithm
  // =========================================================================
  /**
   * Precise loop driven by consumptions and alive count N:
   *
   *   State 1 — Normal Loop (runs until 5 consumptions):
   *     Maintain F = N - 1 regular foods. Each eat increments counter.
   *     After 5 eats → State 2.
   *
   *   State 2 — Bonus Surge (runs once):
   *     Purge floor food. Spawn exactly 1 bonus pellet (pulsing on client).
   *     Eating it grants double length + double score, then → State 3.
   *
   *   State 3 — Chaotic Extra (runs once):
   *     Spawn F = N + 1 regular foods; do NOT refill mid-state.
   *     When all are consumed (counter hits F), reset → State 1.
   */
  _onFoodConsumed(wasBonus) {
    const N = this._aliveCount();

    if (this.state.foodCycleState === 1) {
      // ---- NORMAL ----
      this.state.foodCycleCounter += 1;

      if (this.state.foodCycleCounter >= 5) {
        // Transition → Bonus Surge
        this.state.foodCycleState = 2;
        this.state.foodCycleCounter = 0;
        this._clearFoods();
        this._spawnFood(true); // exactly one bonus block
        this.broadcast("food_phase", { state: 2, label: "BONUS SURGE" });
      } else {
        // Maintain F = N - 1 on the field
        this._ensureFoodCount(Math.max(N - 1, 1), false);
      }
      return;
    }

    if (this.state.foodCycleState === 2) {
      // ---- BONUS (single pellet just eaten) ----
      this.state.foodCycleState = 3;
      this.state.foodCycleCounter = 0;
      this._clearFoods();
      const chaosF = N + 1;
      this._chaosTarget = chaosF;
      this._ensureFoodCount(chaosF, false);
      this.broadcast("food_phase", { state: 3, label: "CHAOS" });
      return;
    }

    if (this.state.foodCycleState === 3) {
      // ---- CHAOS — count downs; no mid-state refill ----
      this.state.foodCycleCounter += 1;
      const target = this._chaosTarget || N + 1;

      if (this.state.foodCycleCounter >= target || this.state.foods.length === 0) {
        // Reset cleanly to Normal Loop
        this.state.foodCycleState = 1;
        this.state.foodCycleCounter = 0;
        this._chaosTarget = 0;
        this._clearFoods();
        this._ensureFoodCount(Math.max(N - 1, 1), false);
        this.broadcast("food_phase", { state: 1, label: "NORMAL" });
      }
      return;
    }
  }

  _clearFoods() {
    while (this.state.foods.length > 0) {
      this.state.foods.pop();
    }
  }

  /**
   * Ensure exactly `count` non-overlapping foods exist (or at least fill up).
   * isBonus only used when spawning fresh pellets in this call.
   */
  _ensureFoodCount(count, isBonus) {
    count = Math.max(0, count | 0);
    // If too many (should be rare), trim from end
    while (this.state.foods.length > count) {
      this.state.foods.pop();
    }
    let guard = 0;
    while (this.state.foods.length < count && guard < 500) {
      guard += 1;
      this._spawnFood(isBonus);
    }
  }

  /**
   * Spawn one food on a free cell (not on snake bodies or existing food).
   */
  _spawnFood(isBonus) {
    const blocked = new Set();
    this.state.players.forEach((p) => {
      for (let i = 0; i < p.body.length; i++) {
        blocked.add(`${p.body[i].x},${p.body[i].y}`);
      }
    });
    for (let i = 0; i < this.state.foods.length; i++) {
      blocked.add(`${this.state.foods[i].x},${this.state.foods[i].y}`);
    }

    // Random free cell with rejection sampling
    for (let attempt = 0; attempt < 800; attempt++) {
      const x = Math.floor(Math.random() * GRID_W);
      const y = Math.floor(Math.random() * GRID_H);
      const key = `${x},${y}`;
      if (blocked.has(key)) continue;

      this._foodSeq += 1;
      const food = new Food(`f${this._foodSeq}`, x, y, !!isBonus);
      this.state.foods.push(food);
      return true;
    }
    return false;
  }
}

module.exports = { SnakeRoom, GRID_W, GRID_H, BASE_TICK_MS };
