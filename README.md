# Voxel Snake Multiplayer

Lag-free multiplayer voxel Snake — **Node.js**, **Express**, **Colyseus**, HTML5 Canvas.

One process serves the website and the realtime game (WebSockets) on the same port.

---

## Why Render (free)

This game needs a **long-lived Node process** with **WebSockets**. Static hosts (Netlify / Vercel Pages alone) cannot run Colyseus rooms.

**[Render](https://render.com)** free Web Service is the best free fit for this project:

| Need | Render Free |
|------|-------------|
| Node + Express | Yes |
| WebSockets (Colyseus) | Yes |
| HTTPS + stable URL | Yes (`*.onrender.com`) |
| Credit card required | No |
| Cost | **$0** |

### Free-tier limits (honest)

- After **~15 minutes with no traffic**, the service **spins down**.
- First visit after sleep can take **~30–60 seconds** to wake (Render shows a loading page).
- Active play (HTTP + WebSocket traffic) keeps it awake.
- Rooms live **in memory** — sleep, redeploy, or restart **ends all matches**.
- **750 free instance hours / month** (sleeping time does not count).

The client **retries and warms** `/health` so free-tier wake-ups are less painful.

---

## Local development

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000) in two browser tabs.

```bash
npm run dev   # auto-restart on file changes (Node --watch)
```

---

## Deploy free on Render (step by step)

### 1. Put the project on GitHub

1. Create a free account at [github.com](https://github.com) if needed.
2. Create a **new repository** (public or private), e.g. `snake-multiplayer`.
3. From this project folder:

```bash
git init
git add .
git commit -m "Ready for Render free deploy"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/snake-multiplayer.git
git push -u origin main
```

(Replace `YOUR_USERNAME` with your GitHub username.)

### 2. Create the free Web Service on Render

1. Sign up at [dashboard.render.com](https://dashboard.render.com/register) (GitHub login is easiest).
2. Click **New** → **Web Service**.
3. Connect your GitHub account and select the `snake-multiplayer` repo.
4. Use these settings:

| Setting | Value |
|---------|--------|
| **Name** | `snake-multiplayer` (or any name) |
| **Region** | Oregon (or closest to you) |
| **Runtime** | Node |
| **Build Command** | `npm install --omit=dev` |
| **Start Command** | `npm start` |
| **Instance Type** | **Free** |
| **Health Check Path** | `/health` |

5. Click **Deploy Web Service**.
6. Wait until the deploy is **Live**. Copy the URL, e.g.  
   `https://snake-multiplayer-xxxx.onrender.com`

### Alternative: Blueprint deploy

If the repo contains `render.yaml`:

1. **New** → **Blueprint**
2. Select the repo
3. Apply — it creates a free Node web service with the correct commands.

### 3. Play with friends

1. Open the `onrender.com` URL on your phone and a friend’s device.
2. Set profile → **Create room** → share the **4-character code**.
3. Friend enters the code → **Join**.

**Tip:** If nobody has opened the site for a while, the first person may wait up to about a minute for the free server to wake. Then create the room and share the code while the service is still awake.

---

## Project layout

```
snake-multiplayer/
├── public/           # Frontend (HTML, CSS, client.js)
├── server/
│   ├── server.js     # Express + Colyseus bootstrap
│   └── SnakeRoom.js  # Authoritative game room
├── render.yaml       # Free Render Blueprint
├── package.json
└── README.md
```

### Important endpoints

| Path | Purpose |
|------|---------|
| `/` | Game UI |
| `/health` | Uptime / Render health checks |
| `/api/rooms/:code` | Resolve 4-char room code → Colyseus room id |
| WebSocket (same host) | Colyseus realtime |

---

## Environment variables

| Variable | Default | Notes |
|----------|---------|--------|
| `PORT` | `3000` | Set automatically by Render |
| `HOST` | `0.0.0.0` | Bind address |
| `NODE_ENV` | — | Set to `production` on Render |

No API keys or database required.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| First load is slow | Free tier cold start — wait ~1 min, refresh once |
| “Room not found” after idle | Free server slept; old room is gone — create a new one |
| Deploy fails on build | Ensure `package.json` / `package-lock.json` are committed |
| WebSocket errors | Confirm service type is **Web Service** (not Static Site) |
| Out of free hours | 750 h/month; next month resets, or upgrade instance |

---

## License

MIT
