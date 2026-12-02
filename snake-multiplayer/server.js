'use strict';
// ============================================================================
// server.js -- runs the game, talks to browsers over WebSockets.
//   node server.js        (then open http://localhost:3000)
// ============================================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const G = require('./game');

const PORT        = process.env.PORT || 3000;
const BOTS        = process.env.BOTS !== undefined ? Number(process.env.BOTS) : 8;
const MAX_PLAYERS = 40;
const SEND_EVERY  = 3;        // send a snapshot every 3rd tick -> 20 per second
const VIEW_RANGE  = 1600;     // only send things within this distance of a player's head

// ---- 1. a tiny web server that hands the browser the game page ---------------
const INDEX = path.join(__dirname, 'public', 'index.html');
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    fs.readFile(INDEX, (err, data) => {
      if (err) { res.writeHead(500); res.end('Could not read index.html'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else {
    res.writeHead(404);
    res.end('Not found');
  }
});

// ---- 2. the one shared game world ---------------------------------------------
const game = G.newGame({ bots: BOTS });
const clients = new Map();    // clientId -> { id, ws, snake, viewX, viewY }
let nextClientId = 1;

// Called by the game whenever a human's snake dies.
game.onDeath = (snake) => {
  const c = clients.get(snake.clientId);
  if (!c) return;
  c.snake = null;             // the camera stays at (viewX, viewY) so they can watch from where they died
  send(c.ws, { t: 'dead', length: Math.floor(snake.length) });
};

function send(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function cleanName(raw) {
  // letters/numbers/spaces only: keeps weird characters (and HTML) out of everyone's leaderboard
  const n = String(raw ?? '').replace(/[^A-Za-z0-9 _.\-]/g, '').trim().slice(0, 16);
  return n || 'Player';
}

// ---- 3. WebSocket connections ---------------------------------------------------
const wss = new WebSocketServer({ server, maxPayload: 1024 });   // our messages are tiny; reject big ones

wss.on('connection', (ws) => {
  const c = { id: nextClientId++, ws, snake: null, viewX: 0, viewY: 0 };
  clients.set(c.id, c);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  send(ws, { t: 'hello', worldRadius: G.WORLD_RADIUS });
  console.log(`+ client ${c.id} connected (${clients.size} connected)`);

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (!m || typeof m !== 'object') return;

    if (m.t === 'join') {
      if (c.snake) return;                                   // already playing
      const humans = [...clients.values()].filter(x => x.snake).length;
      if (humans >= MAX_PLAYERS) { send(ws, { t: 'full' }); return; }
      c.snake = G.spawnPlayer(game, cleanName(m.name));
      c.snake.clientId = c.id;
      send(ws, { t: 'joined', id: c.snake.id });
    } else if (m.t === 'input' && c.snake) {
      // never trust the client: only accept a finite number and a boolean
      if (typeof m.a === 'number' && Number.isFinite(m.a)) c.snake.input.angle = m.a;
      c.snake.input.boost = m.b === 1;
    }
  });

  ws.on('close', () => {
    if (c.snake) G.removeSnake(game, c.snake);
    clients.delete(c.id);
    console.log(`- client ${c.id} left (${clients.size} connected)`);
  });
  ws.on('error', () => {});
});

// every 30s: drop connections that stopped answering (closed laptop, lost wifi...)
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.ws.isAlive) { c.ws.terminate(); continue; }
    c.ws.isAlive = false;
    c.ws.ping();
  }
}, 30000);

// ---- 4. snapshots: what each player gets to see ---------------------------------
function broadcast() {
  // leaderboard is the same for everyone
  const board = game.snakes.slice().sort((a, b) => b.length - a.length).slice(0, 5)
    .map(s => [s.id, s.name, Math.floor(s.length)]);

  // flatten each snake's body once ([x0,y0,x1,y1,...] as whole numbers) and reuse for every client
  const packed = new Map();
  for (const s of game.snakes) {
    const p = new Array(s.segs.length * 2);
    for (let i = 0; i < s.segs.length; i++) { p[i * 2] = Math.round(s.segs[i].x); p[i * 2 + 1] = Math.round(s.segs[i].y); }
    packed.set(s, {
      id: s.id, n: s.name, h: s.hue,
      r: +G.snakeRadius(s).toFixed(1), a: +s.angle.toFixed(2), l: Math.floor(s.length), p,
    });
  }

  for (const c of clients.values()) {
    if (c.ws.readyState !== 1) continue;
    if (c.snake) { c.viewX = c.snake.x; c.viewY = c.snake.y; }

    const snakes = [];
    for (const s of game.snakes) {
      const reach = VIEW_RANGE + s.segs.length * G.snakeSpacing(s);
      const dx = s.x - c.viewX, dy = s.y - c.viewY;
      if (dx * dx + dy * dy <= reach * reach) snakes.push(packed.get(s));
    }
    const food = [];
    for (const f of game.food) {
      const dx = f.x - c.viewX, dy = f.y - c.viewY;
      if (dx * dx + dy * dy <= VIEW_RANGE * VIEW_RANGE) food.push([Math.round(f.x), Math.round(f.y), +f.r.toFixed(1), f.hue]);
    }
    send(c.ws, { t: 's', snakes, food, board });
  }
}

// ---- 5. the game loop -----------------------------------------------------------
let last = Date.now(), acc = 0, tick = 0;
setInterval(() => {
  const now = Date.now();
  acc += Math.min(0.25, (now - last) / 1000);     // clamp so a long stall doesn't cause a huge catch-up
  last = now;
  while (acc >= G.TICK) {
    G.step(game, G.TICK);
    acc -= G.TICK;
    if (++tick % SEND_EVERY === 0) broadcast();
  }
}, 8);

server.listen(PORT, () => console.log(`Game server running: http://localhost:${PORT}  (${BOTS} bots)`));
