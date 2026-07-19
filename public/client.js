/**
 * =============================================================================
 * public/client.js
 * -----------------------------------------------------------------------------
 * Browser client for multiplayer voxel Snake.
 *
 * Responsibilities:
 *   1. LocalStorage profile registry (username + color) + contrast validation
 *   2. Room Hub: create / join-via-code against Express + Colyseus
 *   3. Input pipeline: WASD / Arrows → room.send("move", dir)
 *   4. 60 FPS render loop with linear interpolation (lerp) of opponent bodies
 *   5. Dashboard: color legends, scores, death feed, waiting marquee
 *   6. Countdown / GO overlay driven by server phase + message events
 *
 * Authority model:
 *   - The Colyseus room Schema is the sole source of truth for positions,
 *     scores, food, and phase. This file NEVER invents food or kills.
 *   - Local "prediction" is limited to immediate direction sends; movement
 *     itself is interpolated from server snapshots so all clients converge.
 * =============================================================================
 */

(() => {
  "use strict";

  // ===========================================================================
  // Constants (must stay aligned with server grid)
  // ===========================================================================
  const STORAGE_KEY = "voxel_snake_profile_v1";
  const GRID_W = 40;
  const GRID_H = 40;
  const FALLBACK_COLORS = [
    "#39FF14",
    "#FF6B00",
    "#00E5FF",
    "#FF1493",
    "#FFD600",
    "#B388FF",
  ];

  /** Colyseus client endpoint — same origin as Express static host. */
  function getServerUrl() {
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    return `${protocol}://${location.host}`;
  }

  // ===========================================================================
  // DOM references
  // ===========================================================================
  const $ = (id) => document.getElementById(id);

  const panelProfile = $("panel-profile");
  const panelHub = $("panel-hub");
  const panelGame = $("panel-game");

  const inputUsername = $("input-username");
  const inputColor = $("input-color");
  const colorPreview = $("color-preview");
  const colorHexLabel = $("color-hex-label");
  const colorWarning = $("color-warning");
  const btnProfileConfirm = $("btn-profile-confirm");

  const hubPlayerLabel = $("hub-player-label");
  const selectMaxPlayers = $("select-max-players");
  const btnCreateRoom = $("btn-create-room");
  const inputRoomCode = $("input-room-code");
  const btnJoinRoom = $("btn-join-room");
  const hubError = $("hub-error");
  const btnBackProfile = $("btn-back-profile");

  const displayRoomCode = $("display-room-code");
  const waitingMarquee = $("waiting-marquee");
  const phasePill = $("phase-pill");
  const foodPhaseLabel = $("food-phase-label");
  const scoreboard = $("scoreboard");
  const deathBanner = $("death-banner");
  const btnCopyCode = $("btn-copy-code");
  const btnLeave = $("btn-leave");

  const canvas = $("game-canvas");
  const ctx = canvas.getContext("2d");
  const countdownOverlay = $("countdown-overlay");
  const countdownMarker = $("countdown-marker");
  const finishOverlay = $("finish-overlay");
  const finishTitle = $("finish-title");
  const finishMessage = $("finish-message");
  const btnReturnHub = $("btn-return-hub");

  // ===========================================================================
  // Runtime state
  // ===========================================================================
  /** @type {import('colyseus.js').Client | null} */
  let client = null;
  /** @type {import('colyseus.js').Room | null} */
  let room = null;

  let profile = {
    username: "",
    color: "#39FF14",
  };

  /**
   * Interpolation buffers:
   * For every remote (and local) snake we keep previous + current body
   * snapshots with timestamps. The render loop lerps between them so
   * block-step server ticks look smooth at ~60 FPS.
   *
   * Map: sessionId → {
   *   prev: [{x,y},…],
   *   curr: [{x,y},…],
   *   t0: number,   // performance.now when prev was set
   *   t1: number,   // performance.now when curr arrived
   *   color, username, direction, alive, score
   * }
   */
  const lerpBags = new Map();

  /** Last known server tick interval (ms) — drives lerp window. */
  let lastTickMs = 130;

  /** RAF handle */
  let rafId = 0;

  /** When true, keyboard input is armed (phase === playing). */
  let inputEnabled = false;

  // ===========================================================================
  // Color / profile helpers (mirrors server Visibility Restriction Algorithm)
  // ===========================================================================

  function randomFallbackColor() {
    return FALLBACK_COLORS[(Math.random() * FALLBACK_COLORS.length) | 0];
  }

  /**
   * Reject near-blacks (#000–#222), low-luminance colors, and bad hex.
   * Returns a validated uppercase #RRGGBB string.
   */
  function sanitizeColor(input, { showWarning = false } = {}) {
    if (typeof input !== "string") {
      if (showWarning) showColorWarning(true);
      return randomFallbackColor();
    }
    let hex = input.trim();
    if (/^#?[0-9a-fA-F]{8}$/.test(hex)) {
      hex = hex.slice(0, hex.startsWith("#") ? 7 : 6);
    }
    if (!hex.startsWith("#")) hex = `#${hex}`;
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
      if (showWarning) showColorWarning(true);
      return randomFallbackColor();
    }

    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);

    if (r <= 0x22 && g <= 0x22 && b <= 0x22) {
      if (showWarning) showColorWarning(true);
      return randomFallbackColor();
    }

    const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
    if (luminance < 45) {
      if (showWarning) showColorWarning(true);
      return randomFallbackColor();
    }

    if (showWarning) showColorWarning(false);
    return hex.toUpperCase();
  }

  function showColorWarning(on) {
    colorWarning.hidden = !on;
  }

  function applyColorToUi(hex) {
    inputColor.value = hex;
    colorPreview.style.background = hex;
    colorPreview.style.boxShadow = `0 0 12px ${hex}88`;
    colorHexLabel.textContent = hex;
  }

  function loadProfile() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data.username) {
        profile.username = String(data.username).slice(0, 16);
        inputUsername.value = profile.username;
      }
      if (data.color) {
        profile.color = sanitizeColor(data.color);
        applyColorToUi(profile.color);
      }
    } catch (err) {
      console.warn("[profile] localStorage read failed", err);
    }
  }

  function saveProfile() {
    profile.username = (inputUsername.value || "Player").trim().slice(0, 16) || "Player";
    profile.color = sanitizeColor(inputColor.value, { showWarning: true });
    applyColorToUi(profile.color);
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ username: profile.username, color: profile.color })
      );
    } catch (err) {
      console.warn("[profile] localStorage write failed", err);
    }
  }

  // ===========================================================================
  // Panel navigation
  // ===========================================================================

  function showPanel(name) {
    const map = {
      profile: panelProfile,
      hub: panelHub,
      game: panelGame,
    };
    Object.entries(map).forEach(([key, el]) => {
      const active = key === name;
      el.hidden = !active;
      el.classList.toggle("panel-active", active);
    });
  }

  function setHubError(msg) {
    if (!msg) {
      hubError.hidden = true;
      hubError.textContent = "";
      return;
    }
    hubError.hidden = false;
    hubError.textContent = msg;
  }

  // ===========================================================================
  // Colyseus connection
  // ===========================================================================

  function ensureClient({ forceNew = false } = {}) {
    if (forceNew || !client) {
      // global Colyseus from unpkg UMD build
      client = new Colyseus.Client(getServerUrl());
    }
    return client;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Free hosts (e.g. Render Free) may spin down after idle.
   * Warm the process via /health and retry the action a few times.
   */
  async function withServerWake(action, { label = "Connecting" } = {}) {
    const maxAttempts = 8;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        if (attempt > 1) {
          setHubError(
            `${label}: waking free server… (${attempt}/${maxAttempts}). First wake can take ~1 min.`
          );
          ensureClient({ forceNew: true });
          try {
            await fetch("/health", { cache: "no-store" });
          } catch (_) {
            /* still spinning up */
          }
          await sleep(2500);
        } else {
          // Best-effort warm-up before first attempt
          try {
            await fetch("/health", { cache: "no-store" });
          } catch (_) {
            /* ignore */
          }
        }
        return await action();
      } catch (err) {
        lastError = err;
        console.warn(`[net] ${label} attempt ${attempt} failed:`, err);
      }
    }

    throw lastError || new Error(`${label} failed after retries.`);
  }

  /**
   * Wire Schema listeners + custom messages after a successful join/create.
   */
  function bindRoom(joinedRoom) {
    room = joinedRoom;
    lerpBags.clear();
    inputEnabled = false;
    finishOverlay.hidden = true;
    countdownOverlay.hidden = true;

    displayRoomCode.textContent = room.state.roomCode || "————";
    showPanel("game");
    updateLobbyUi();
    updateScoreboard();
    startRenderLoop();

    // First full state patch — Schema fields can be briefly undefined at join
    // resolve time; this guarantees room code / scoreboard populate immediately.
    if (typeof room.onStateChange === "function") {
      room.onStateChange.once((state) => {
        displayRoomCode.textContent = state.roomCode || displayRoomCode.textContent;
        lastTickMs = state.tickMs || lastTickMs;
        updateLobbyUi();
        updateScoreboard();
        // Seed lerp bags for everyone already present
        state.players.forEach((player, sessionId) => {
          capturePlayerSnapshot(sessionId, player, true);
        });
      });
    }

    // ------------------------------------------------------------------
    // Schema change hooks — rebuild lerp targets when bodies patch in
    // ------------------------------------------------------------------
    room.state.players.onAdd((player, sessionId) => {
      capturePlayerSnapshot(sessionId, player, true);
      player.body.onChange = () => capturePlayerSnapshot(sessionId, player, false);
      player.body.onAdd = () => capturePlayerSnapshot(sessionId, player, false);
      player.body.onRemove = () => capturePlayerSnapshot(sessionId, player, false);
      player.listen("score", () => updateScoreboard());
      player.listen("alive", () => updateScoreboard());
      player.listen("username", () => updateScoreboard());
      player.listen("color", () => updateScoreboard());
      player.listen("direction", () => {
        const bag = lerpBags.get(sessionId);
        if (bag) bag.direction = player.direction;
      });
      updateLobbyUi();
      updateScoreboard();
    });

    room.state.players.onRemove((player, sessionId) => {
      lerpBags.delete(sessionId);
      updateLobbyUi();
      updateScoreboard();
    });

    room.state.foods.onAdd(() => {});
    room.state.foods.onRemove(() => {});

    room.state.listen("phase", (value) => {
      onPhaseChange(value);
    });
    room.state.listen("countdown", (value) => {
      if (room.state.phase === "countdown" && value > 0) {
        flashCountdown(String(value), false);
      }
    });
    room.state.listen("lastDeathMessage", (value) => {
      if (value) {
        deathBanner.textContent = value;
        // Retrigger CSS animation
        deathBanner.style.animation = "none";
        // force reflow
        void deathBanner.offsetWidth;
        deathBanner.style.animation = "";
      }
    });
    room.state.listen("tickMs", (value) => {
      if (typeof value === "number" && value > 0) lastTickMs = value;
    });
    room.state.listen("foodCycleState", (value) => {
      const labels = { 1: "NORMAL", 2: "BONUS SURGE", 3: "CHAOS" };
      foodPhaseLabel.textContent = `Food: ${labels[value] || value}`;
    });
    room.state.listen("maxPlayers", () => updateLobbyUi());
    room.state.listen("roomCode", (code) => {
      displayRoomCode.textContent = code || "————";
    });
    room.state.listen("winnerName", () => {});

    // Custom messages (SFX / one-shot UI)
    room.onMessage("countdown_tick", (msg) => {
      flashCountdown(String(msg.value), false);
    });
    room.onMessage("countdown_go", () => {
      flashCountdown("GO!", true);
    });
    room.onMessage("match_live", () => {
      setTimeout(() => {
        countdownOverlay.hidden = true;
      }, 450);
    });
    room.onMessage("match_over", (msg) => {
      inputEnabled = false;
      finishTitle.textContent = msg.winner ? `${msg.winner} Wins!` : "Draw";
      finishMessage.textContent = msg.message || "Match over";
      finishOverlay.hidden = false;
    });
    room.onMessage("death", (msg) => {
      if (msg && msg.message) deathBanner.textContent = msg.message;
    });
    room.onMessage("food_phase", (msg) => {
      foodPhaseLabel.textContent = `Food: ${msg.label || msg.state}`;
    });

    room.onError((code, message) => {
      console.error("[room error]", code, message);
      setHubError(`Room error: ${message || code}`);
    });

    room.onLeave((code) => {
      console.log("[room leave]", code);
      stopRenderLoop();
      room = null;
      inputEnabled = false;
      // If user left intentionally we already navigated; otherwise bounce hub
      if (panelGame.classList.contains("panel-active")) {
        showPanel("hub");
        setHubError(code === 1000 ? "" : `Disconnected (${code})`);
      }
    });

    // Initial phase sync (in case we joined mid-lobby)
    onPhaseChange(room.state.phase);
  }

  /**
   * Snapshot a player's body into the lerp bag.
   * forceReset=true seeds prev=curr (spawn / first see).
   */
  function capturePlayerSnapshot(sessionId, player, forceReset) {
    const body = [];
    player.body.forEach((seg) => {
      body.push({ x: seg.x, y: seg.y });
    });

    const now = performance.now();
    const existing = lerpBags.get(sessionId);

    if (!existing || forceReset) {
      lerpBags.set(sessionId, {
        prev: body.map((s) => ({ ...s })),
        curr: body.map((s) => ({ ...s })),
        t0: now,
        t1: now,
        color: player.color,
        username: player.username,
        direction: player.direction,
        alive: player.alive,
        score: player.score,
      });
      return;
    }

    // Slide curr → prev, install new curr
    existing.prev = existing.curr.map((s) => ({ ...s }));
    existing.curr = body.map((s) => ({ ...s }));
    existing.t0 = existing.t1;
    existing.t1 = now;
    // Avoid zero-span (would divide by 0 in lerp alpha)
    if (existing.t1 <= existing.t0) existing.t1 = existing.t0 + 1;
    existing.color = player.color;
    existing.username = player.username;
    existing.direction = player.direction;
    existing.alive = player.alive;
    existing.score = player.score;
  }

  /**
   * Also poll all players each frame-start from state in case onChange
   * misses nested segment field patches (schema patch edge cases).
   */
  function pollAllSnapshots() {
    if (!room || !room.state) return;
    room.state.players.forEach((player, sessionId) => {
      const bag = lerpBags.get(sessionId);
      // Detect body mutation by signature
      let sig = `${player.alive}|${player.body.length}|`;
      for (let i = 0; i < player.body.length; i++) {
        sig += `${player.body[i].x},${player.body[i].y};`;
      }
      if (!bag || bag._sig !== sig) {
        capturePlayerSnapshot(sessionId, player, !bag);
        const b = lerpBags.get(sessionId);
        if (b) b._sig = sig;
      } else {
        bag.score = player.score;
        bag.alive = player.alive;
        bag.color = player.color;
        bag.direction = player.direction;
      }
    });
  }

  async function createRoom() {
    setHubError("");
    btnCreateRoom.disabled = true;
    try {
      const maxPlayers = parseInt(selectMaxPlayers.value, 10) || 2;
      const joined = await withServerWake(
        async () => {
          ensureClient();
          return client.create("snake", {
            maxPlayers,
            username: profile.username,
            color: profile.color,
          });
        },
        { label: "Create room" }
      );
      setHubError("");
      bindRoom(joined);
    } catch (err) {
      console.error(err);
      setHubError(
        err.message ||
          "Failed to create room. If the free server was asleep, wait ~1 min and try again."
      );
    } finally {
      btnCreateRoom.disabled = false;
    }
  }

  async function joinRoomByCode() {
    setHubError("");
    const code = (inputRoomCode.value || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) {
      setHubError("Enter a valid 4-character room code.");
      return;
    }
    btnJoinRoom.disabled = true;
    try {
      const joined = await withServerWake(
        async () => {
          // Resolve short code → Colyseus roomId via Express API
          const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, {
            cache: "no-store",
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(data.error || "Room not found.");
          }
          if (data.locked) {
            throw new Error("That match already started.");
          }
          ensureClient();
          return client.joinById(data.roomId, {
            username: profile.username,
            color: profile.color,
          });
        },
        { label: "Join room" }
      );
      setHubError("");
      bindRoom(joined);
    } catch (err) {
      console.error(err);
      setHubError(
        err.message ||
          "Failed to join room. Room may have closed when the free server slept."
      );
    } finally {
      btnJoinRoom.disabled = false;
    }
  }

  async function leaveRoom() {
    inputEnabled = false;
    stopRenderLoop();
    try {
      if (room) await room.leave(true);
    } catch (_) {
      /* ignore */
    }
    room = null;
    showPanel("hub");
  }

  // ===========================================================================
  // Lobby / dashboard UI
  // ===========================================================================

  function updateLobbyUi() {
    if (!room) return;
    const y = room.state.maxPlayers || 0;
    const x = room.state.players.size;
    const phase = room.state.phase;

    if (phase === "lobby") {
      waitingMarquee.textContent = `Waiting for players (${x}/${y})…`;
      waitingMarquee.hidden = false;
    } else if (phase === "countdown") {
      waitingMarquee.textContent = "Lobby full — countdown locked in!";
      waitingMarquee.hidden = false;
    } else {
      waitingMarquee.hidden = true;
    }

    phasePill.textContent = String(phase || "lobby").toUpperCase();
    phasePill.dataset.phase = phase || "lobby";
  }

  function updateScoreboard() {
    if (!room) return;
    const selfId = room.sessionId;
    const rows = [];
    room.state.players.forEach((p, id) => {
      rows.push({
        id,
        username: p.username,
        color: p.color,
        score: p.score,
        len: p.body.length,
        alive: p.alive,
        self: id === selfId,
      });
    });
    // Sort: alive first, then score desc
    rows.sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return b.score - a.score;
    });

    scoreboard.innerHTML = rows
      .map(
        (r) => `
      <li class="${r.self ? "is-self" : ""} ${r.alive ? "" : "is-dead"}">
        <span class="score-swatch" style="background:${r.color}"></span>
        <span class="score-name">${escapeHtml(r.username)}${r.self ? " (you)" : ""}</span>
        <span class="score-meta">${r.score} · L${r.len}</span>
      </li>`
      )
      .join("");
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function onPhaseChange(phase) {
    updateLobbyUi();
    if (phase === "countdown") {
      inputEnabled = false;
      countdownOverlay.hidden = false;
      const v = room && room.state.countdown > 0 ? room.state.countdown : 3;
      flashCountdown(String(v), false);
    } else if (phase === "playing") {
      inputEnabled = true;
      // Overlay hidden after GO message; safety hide:
      setTimeout(() => {
        if (room && room.state.phase === "playing") {
          countdownOverlay.hidden = true;
        }
      }, 800);
    } else if (phase === "finished") {
      inputEnabled = false;
    } else {
      inputEnabled = false;
      countdownOverlay.hidden = true;
    }
  }

  function flashCountdown(text, isGo) {
    countdownOverlay.hidden = false;
    countdownMarker.textContent = text;
    countdownMarker.classList.toggle("is-go", !!isGo);
    // Retrigger pop animation
    countdownMarker.style.animation = "none";
    void countdownMarker.offsetWidth;
    countdownMarker.style.animation = "";
    // Instant synthesized beep (Web Audio) — no file fetch lag
    playCountdownBeep(!!isGo, text);
  }

  // ===========================================================================
  // Countdown SFX — Web Audio API (zero network, zero decode delay)
  // Oscillator tones only: ready the same frame as the "3/2/1/GO" flash.
  // ===========================================================================
  let audioCtx = null;
  let lastBeepKey = "";
  let lastBeepAt = 0;

  /** Unlock / create AudioContext after a user gesture (browser autoplay policy). */
  function ensureAudio() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  /**
   * Short square/triangle blip:
   *   3 → lower tick, 2 → mid, 1 → higher, GO! → bright double-hit fanfare.
   * Duration ~70–140ms so it never trails the next second.
   */
  function playCountdownBeep(isGo, text) {
    const key = isGo ? "GO" : String(text);
    const now = performance.now();
    // Dedupe: phase listen + message both fire the same tick
    if (key === lastBeepKey && now - lastBeepAt < 180) return;
    lastBeepKey = key;
    lastBeepAt = now;

    const ctx = ensureAudio();
    if (!ctx) return;

    const t0 = ctx.currentTime;

    if (isGo) {
      // Punchy two-note "GO" — still under ~150ms total
      beepTone(ctx, t0, 880, 0.09, 0.12);
      beepTone(ctx, t0 + 0.08, 1320, 0.11, 0.14);
      return;
    }

    const n = parseInt(text, 10);
    // Rising pitch into the start: 3→520Hz, 2→660Hz, 1→820Hz
    const freq = n === 3 ? 520 : n === 2 ? 660 : n === 1 ? 820 : 600;
    beepTone(ctx, t0, freq, 0.07, 0.11);
  }

  function beepTone(ctx, when, freq, duration, peakGain) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "square";
    osc.frequency.setValueAtTime(freq, when);
    // Snappy envelope — attack ~2ms, quick release (no muddy hang)
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(peakGain, when + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(when);
    osc.stop(when + duration + 0.02);
  }

  // ===========================================================================
  // Input — WASD / Arrows → server
  // ===========================================================================

  const KEY_TO_DIR = {
    ArrowUp: "UP",
    ArrowDown: "DOWN",
    ArrowLeft: "LEFT",
    ArrowRight: "RIGHT",
    w: "UP",
    W: "UP",
    s: "DOWN",
    S: "DOWN",
    a: "LEFT",
    A: "LEFT",
    d: "RIGHT",
    D: "RIGHT",
  };

  window.addEventListener(
    "keydown",
    (e) => {
      const dir = KEY_TO_DIR[e.key];
      if (!dir) return;
      // Prevent page scroll when using arrows during play
      if (e.key.startsWith("Arrow")) e.preventDefault();
      if (!room || !inputEnabled) return;
      // Immediate send — server suicide interceptor drops illegal 180s
      room.send("move", dir);
    },
    { passive: false }
  );

  // ===========================================================================
  // Rendering — 60 FPS with linear interpolation
  // ===========================================================================

  function startRenderLoop() {
    stopRenderLoop();
    const frame = () => {
      rafId = requestAnimationFrame(frame);
      draw();
    };
    rafId = requestAnimationFrame(frame);
  }

  function stopRenderLoop() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function clamp01(t) {
    return t < 0 ? 0 : t > 1 ? 1 : t;
  }

  function draw() {
    if (!room) return;

    // Keep lerp bags fresh even if schema callbacks miss a nested field
    pollAllSnapshots();
    updateLobbyUi();

    const w = canvas.width;
    const h = canvas.height;
    const cellW = w / GRID_W;
    const cellH = h / GRID_H;

    // --- Backdrop: neutral high-contrast grid ---
    ctx.fillStyle = "#1a1f28";
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = "#242b38";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= GRID_W; x++) {
      ctx.moveTo(x * cellW + 0.5, 0);
      ctx.lineTo(x * cellW + 0.5, h);
    }
    for (let y = 0; y <= GRID_H; y++) {
      ctx.moveTo(0, y * cellH + 0.5);
      ctx.lineTo(w, y * cellH + 0.5);
    }
    ctx.stroke();

    // --- Food ---
    const now = performance.now();
    const pulse = 0.5 + 0.5 * Math.sin(now / 180);

    room.state.foods.forEach((food) => {
      const px = food.x * cellW;
      const py = food.y * cellH;
      if (food.isBonus) {
        // Pulsing bonus pellet
        const pad = cellW * (0.12 - 0.06 * pulse);
        const grd = ctx.createRadialGradient(
          px + cellW / 2,
          py + cellH / 2,
          2,
          px + cellW / 2,
          py + cellH / 2,
          cellW * 0.55
        );
        grd.addColorStop(0, "#fff7a0");
        grd.addColorStop(0.45, "#ffc107");
        grd.addColorStop(1, "#ff6f00");
        ctx.fillStyle = grd;
        roundRect(ctx, px + pad, py + pad, cellW - pad * 2, cellH - pad * 2, 4);
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#000";
        ctx.stroke();
      } else {
        ctx.fillStyle = "#ff4d6d";
        const m = cellW * 0.18;
        roundRect(ctx, px + m, py + m, cellW - m * 2, cellH - m * 2, 3);
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#000";
        ctx.stroke();
      }
    });

    // --- Snakes (interpolated) ---
    // Use tickMs as the nominal span for alpha so motion eases across a full
    // server step even when patch timing jitters.
    const spanFallback = Math.max(50, lastTickMs || 130);

    lerpBags.forEach((bag, sessionId) => {
      if (!bag.curr || bag.curr.length === 0) return;

      const span = Math.max(16, bag.t1 - bag.t0 || spanFallback);
      // Alpha progresses from last snapshot toward "now", capped at 1
      let alpha = clamp01((now - bag.t1) / spanFallback);
      // When a fresh snapshot just landed, blend from prev→curr over span
      const sincePrev = now - bag.t0;
      if (sincePrev < span) {
        alpha = clamp01(sincePrev / span);
      } else {
        alpha = 1;
      }

      const segs = interpolateBody(bag.prev, bag.curr, alpha);
      const n = segs.length;
      if (n === 0) return;

      for (let i = n - 1; i >= 0; i--) {
        const seg = segs[i];
        const isHead = i === 0;
        const isTail = i === n - 1 && n > 1;

        // Tail taper: shrink final segment toward center
        let inset = 1;
        if (isTail) inset = cellW * 0.22;
        else if (i > n * 0.7) inset = cellW * 0.08;

        const px = seg.x * cellW + inset;
        const py = seg.y * cellH + inset;
        const pw = cellW - inset * 2;
        const ph = cellH - inset * 2;

        // Dim dead snakes
        ctx.globalAlpha = bag.alive === false ? 0.35 : 1;

        ctx.fillStyle = bag.color || "#39FF14";
        roundRect(ctx, px, py, pw, ph, isHead ? 4 : 2);
        ctx.fill();

        // High-contrast 2px black silhouette border
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#000000";
        ctx.stroke();

        if (isHead) {
          drawEyes(ctx, px, py, pw, ph, bag.direction || "RIGHT", bag.alive !== false);
        }
      }
      ctx.globalAlpha = 1;
    });

    // Periodic scoreboard refresh (cheap)
    if ((now / 200) | 0 !== draw._lastBoard) {
      draw._lastBoard = (now / 200) | 0;
      updateScoreboard();
    }
  }

  /**
   * Lerp each segment index independently. If lengths differ (growth/death),
   * pad with the shorter side's last known segment.
   */
  function interpolateBody(prev, curr, t) {
    const len = Math.max(prev.length, curr.length);
    const out = [];
    for (let i = 0; i < len; i++) {
      const a = prev[i] || prev[prev.length - 1] || curr[i] || { x: 0, y: 0 };
      const b = curr[i] || curr[curr.length - 1] || a;
      out.push({
        x: lerp(a.x, b.x, t),
        y: lerp(a.y, b.y, t),
      });
    }
    // Prefer curr length for drawing (authoritative anatomy)
    if (curr.length && out.length > curr.length) {
      return out.slice(0, curr.length);
    }
    return out;
  }

  /**
   * Digital eyes on the head, oriented by heading vector.
   */
  function drawEyes(ctx, px, py, pw, ph, dir, alive) {
    const eyeR = Math.max(2, pw * 0.12);
    const cx = px + pw / 2;
    const cy = py + ph / 2;
    let ox = 0;
    let oy = 0;
    const off = pw * 0.18;
    switch (dir) {
      case "UP":
        oy = -off;
        break;
      case "DOWN":
        oy = off;
        break;
      case "LEFT":
        ox = -off;
        break;
      case "RIGHT":
      default:
        ox = off;
        break;
    }

    // Pair of eyes perpendicular to heading
    let ex1, ey1, ex2, ey2;
    if (dir === "UP" || dir === "DOWN") {
      ex1 = cx - pw * 0.18 + ox * 0.3;
      ex2 = cx + pw * 0.18 + ox * 0.3;
      ey1 = ey2 = cy + oy;
    } else {
      ey1 = cy - ph * 0.18 + oy * 0.3;
      ey2 = cy + ph * 0.18 + oy * 0.3;
      ex1 = ex2 = cx + ox;
    }

    ctx.fillStyle = alive ? "#ffffff" : "#888888";
    ctx.beginPath();
    ctx.arc(ex1, ey1, eyeR, 0, Math.PI * 2);
    ctx.arc(ex2, ey2, eyeR, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#000000";
    const pupil = eyeR * 0.45;
    ctx.beginPath();
    ctx.arc(ex1 + ox * 0.15, ey1 + oy * 0.15, pupil, 0, Math.PI * 2);
    ctx.arc(ex2 + ox * 0.15, ey2 + oy * 0.15, pupil, 0, Math.PI * 2);
    ctx.fill();
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  // ===========================================================================
  // Event wiring
  // ===========================================================================

  inputColor.addEventListener("input", () => {
    const safe = sanitizeColor(inputColor.value, { showWarning: true });
    applyColorToUi(safe);
  });

  document.querySelectorAll(".preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      const c = sanitizeColor(btn.getAttribute("data-color"), { showWarning: true });
      applyColorToUi(c);
    });
  });

  btnProfileConfirm.addEventListener("click", () => {
    // Unlock Web Audio on this gesture so countdown beeps are instant later
    ensureAudio();
    saveProfile();
    hubPlayerLabel.textContent = `${profile.username}`;
    hubPlayerLabel.style.color = profile.color;
    showPanel("hub");
  });

  btnBackProfile.addEventListener("click", () => {
    showPanel("profile");
  });

  btnCreateRoom.addEventListener("click", () => {
    createRoom();
  });

  btnJoinRoom.addEventListener("click", () => {
    joinRoomByCode();
  });

  inputRoomCode.addEventListener("input", () => {
    inputRoomCode.value = inputRoomCode.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  });

  inputRoomCode.addEventListener("keydown", (e) => {
    if (e.key === "Enter") joinRoomByCode();
  });

  btnCopyCode.addEventListener("click", async () => {
    const code = displayRoomCode.textContent || "";
    try {
      await navigator.clipboard.writeText(code);
      btnCopyCode.textContent = "Copied";
      setTimeout(() => {
        btnCopyCode.textContent = "Copy";
      }, 1200);
    } catch (_) {
      btnCopyCode.textContent = "Fail";
      setTimeout(() => {
        btnCopyCode.textContent = "Copy";
      }, 1200);
    }
  });

  btnLeave.addEventListener("click", () => {
    leaveRoom();
  });

  btnReturnHub.addEventListener("click", () => {
    leaveRoom();
  });

  // Keep canvas backing-store crisp on HiDPI
  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Logical grid remains 640 CSS reference; draw buffer scales with DPR
    const size = Math.round(Math.min(rect.width, 640) * dpr) || 640;
    if (canvas.width !== size) {
      canvas.width = size;
      canvas.height = size;
    }
  }
  window.addEventListener("resize", resizeCanvas);

  // ===========================================================================
  // Boot
  // ===========================================================================
  applyColorToUi(profile.color);
  loadProfile();
  resizeCanvas();
  showPanel("profile");

  console.log(
    "[Voxel Snake] client ready — server",
    getServerUrl(),
    "| profile",
    profile
  );
})();
