'use strict';
// ============================================================================
// game.js -- the game rules. No networking, no drawing, no DOM.
// The server imports this and calls step() 60 times a second.
// ============================================================================

const WORLD_RADIUS = 2500;     // circular arena
const FOOD_COUNT   = 500;      // pellets are topped up to this many; dead snakes can push it higher
const FOOD_MAX     = 1500;
const TICK         = 1 / 60;   // fixed simulation step (seconds)
const START_LEN    = 20;
const MIN_LEN      = 10;       // can't boost below this length
const TURN_RATE    = 4.5;      // max radians/second a snake can turn
const SPEED        = 180;      // pixels/second
const BOOST_SPEED  = 320;
const BOOST_DRAIN  = 4;        // segments lost per second while boosting
const CELL         = 100;      // spatial-grid cell size

function rand(min, max) { return min + Math.random() * (max - min); }

function wrapAngle(a) {
  while (a >  Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function makeFood() {
  const d = Math.sqrt(Math.random()) * (WORLD_RADIUS - 60);   // uniform inside the circle
  const a = rand(0, Math.PI * 2);
  const r = rand(4, 8);
  return { x: Math.cos(a) * d, y: Math.sin(a) * d, r, value: r / 10, hue: Math.floor(rand(0, 360)) };
}

function snakeRadius(s)  { return 8 + Math.min(s.length, 400) * 0.04; }
function snakeSpacing(s) { return snakeRadius(s) * 0.7; }

function makeSnake(game, x, y, angle, name, isBot) {
  const segs = [];
  for (let i = 0; i < START_LEN; i++) segs.push({ x: x - Math.cos(angle) * i * 7, y: y - Math.sin(angle) * i * 7 });
  return {
    id: game.nextId++,
    name, isBot,
    x, y, angle,
    segs,                 // segs[0] is the head, last is the tail
    length: START_LEN,    // float; segs.length follows floor(length)
    hue: Math.floor(rand(0, 360)),
    alive: true,
    input: { angle, boost: false },                                    // humans: set by the server from network messages
    ai: isBot ? { wander: angle, wanderT: 0, food: null, foodT: 0 } : null,
    clientId: null,                                                    // which connection controls this snake (humans only)
  };
}

// Pick a spawn point that is as far as possible from existing snakes (best of 10 random tries).
function findSpawn(game) {
  let best = { x: 0, y: 0 }, bestD = -1;
  for (let i = 0; i < 10; i++) {
    const d = Math.sqrt(Math.random()) * (WORLD_RADIUS - 700), a = rand(0, Math.PI * 2);
    const x = Math.cos(a) * d, y = Math.sin(a) * d;
    let nearest = Infinity;
    for (const s of game.snakes) {
      for (let j = 0; j < s.segs.length; j += 3) {
        const dx = s.segs[j].x - x, dy = s.segs[j].y - y;
        nearest = Math.min(nearest, dx * dx + dy * dy);
      }
    }
    if (nearest > bestD) { bestD = nearest; best = { x, y }; }
  }
  return best;
}

function spawnBot(game) {
  const p = findSpawn(game);
  const bot = makeSnake(game, p.x, p.y, rand(0, Math.PI * 2), 'Bot ' + (++game.botSeq), true);
  game.snakes.push(bot);
  return bot;
}

function spawnPlayer(game, name) {
  const p = findSpawn(game);
  const s = makeSnake(game, p.x, p.y, rand(0, Math.PI * 2), name, false);
  game.snakes.push(s);
  return s;
}

function newGame(opts = {}) {
  const game = { snakes: [], food: [], grid: new Map(), botSeq: 0, nextId: 1, onDeath: null };
  for (let i = 0; i < (opts.bots ?? 8); i++) spawnBot(game);
  for (let i = 0; i < FOOD_COUNT; i++) game.food.push(makeFood());
  return game;
}

// Remove a snake immediately (player disconnected). It still drops its food.
function removeSnake(game, s) {
  if (!s.alive) return;
  killSnake(game, s);
  game.snakes = game.snakes.filter(o => o !== s);
}

// ---- spatial grid: "which body segments are near this point?" without checking everything
function cellKey(cx, cy) { return cx * 100003 + cy; }

function buildGrid(snakes) {
  const grid = new Map();
  for (const s of snakes) {
    for (let i = 0; i < s.segs.length; i++) {
      const seg = s.segs[i];
      const k = cellKey(Math.floor(seg.x / CELL), Math.floor(seg.y / CELL));
      let cell = grid.get(k);
      if (!cell) grid.set(k, cell = []);
      cell.push({ owner: s, seg });
    }
  }
  return grid;
}

function queryGrid(grid, x, y, fn) {
  const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL);
  for (let i = -1; i <= 1; i++) {
    for (let j = -1; j <= 1; j++) {
      const cell = grid.get(cellKey(cx + i, cy + j));
      if (cell) for (let n = 0; n < cell.length; n++) fn(cell[n]);
    }
  }
}

// ---- bot brain: returns the same { angle, boost } input a human would send
function nearestFood(food, x, y, maxDist) {
  let best = null, bestD = maxDist * maxDist;
  for (const f of food) {
    const dx = f.x - x, dy = f.y - y, d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = f; }
  }
  return best;
}

function botThink(game, s, dt) {
  const ai = s.ai;
  const r = snakeRadius(s);

  ai.wanderT -= dt;
  if (ai.wanderT <= 0) { ai.wanderT = rand(0.5, 2); ai.wander = s.angle + rand(-1.2, 1.2); }
  let target = ai.wander;

  ai.foodT -= dt;
  if (ai.foodT <= 0) { ai.foodT = 0.25; ai.food = nearestFood(game.food, s.x, s.y, 350); }
  if (ai.food) target = Math.atan2(ai.food.y - s.y, ai.food.x - s.x);

  // avoid other snakes: look at a point just ahead and turn away from whatever body is there
  const look = r * 4 + 50;
  const px = s.x + Math.cos(s.angle) * look, py = s.y + Math.sin(s.angle) * look;
  let danger = null, best = Infinity;
  queryGrid(game.grid, px, py, e => {
    if (e.owner === s) return;
    const d = Math.hypot(e.seg.x - px, e.seg.y - py);
    if (d < r + snakeRadius(e.owner) + 35 && d < best) { best = d; danger = e; }
  });
  if (danger) {
    const dx = danger.seg.x - s.x, dy = danger.seg.y - s.y;
    const cross = Math.cos(s.angle) * dy - Math.sin(s.angle) * dx;
    target = s.angle - (cross >= 0 ? 1 : -1) * 1.5;
  }

  // avoid the wall (highest priority)
  if (Math.hypot(s.x, s.y) > WORLD_RADIUS - 300) target = Math.atan2(-s.y, -s.x);

  return { angle: target, boost: false };
}

// ---- movement + eating
function moveSnake(game, s, input, dt) {
  const diff = wrapAngle(input.angle - s.angle);
  const maxTurn = TURN_RATE * dt;
  s.angle = wrapAngle(s.angle + Math.max(-maxTurn, Math.min(maxTurn, diff)));

  const boosting = input.boost && s.length > MIN_LEN;
  if (boosting) s.length = Math.max(MIN_LEN, s.length - BOOST_DRAIN * dt);

  const speed = boosting ? BOOST_SPEED : SPEED;
  s.x += Math.cos(s.angle) * speed * dt;
  s.y += Math.sin(s.angle) * speed * dt;

  const want = Math.floor(s.length);
  while (s.segs.length < want) { const t = s.segs[s.segs.length - 1]; s.segs.push({ x: t.x, y: t.y }); }
  while (s.segs.length > want) s.segs.pop();

  s.segs[0].x = s.x; s.segs[0].y = s.y;
  const spacing = snakeSpacing(s);
  for (let i = 1; i < s.segs.length; i++) {
    const prev = s.segs[i - 1], cur = s.segs[i];
    const dx = prev.x - cur.x, dy = prev.y - cur.y;
    const dist = Math.hypot(dx, dy);
    if (dist > spacing) {
      const k = (dist - spacing) / dist;
      cur.x += dx * k;
      cur.y += dy * k;
    }
  }

  const headR = snakeRadius(s);
  const food = game.food;
  for (let i = food.length - 1; i >= 0; i--) {
    const f = food[i];
    const reach = headR + f.r + 4;
    const dx = f.x - s.x, dy = f.y - s.y;
    if (dx * dx + dy * dy < reach * reach) {
      s.length += f.value;
      food[i] = food[food.length - 1];
      food.pop();
    }
  }

  if (Math.hypot(s.x, s.y) > WORLD_RADIUS - headR) s.alive = false;   // hit the wall
}

// A dead snake turns into food along its body.
function killSnake(game, s) {
  s.alive = false;
  const count = Math.ceil(s.segs.length / 2);
  const value = (s.length * 0.8) / count;
  const r = 5 + Math.min(value * 4, 5);
  for (let i = 0; i < s.segs.length && game.food.length < FOOD_MAX; i += 2) {
    const seg = s.segs[i];
    game.food.push({ x: seg.x + rand(-4, 4), y: seg.y + rand(-4, 4), r, value, hue: s.hue });
  }
}

// Advance the whole world by dt seconds.
function step(game, dt) {
  // 1. everyone decides what to do and moves
  for (const s of game.snakes) {
    const inp = s.isBot ? botThink(game, s, dt) : s.input;
    moveSnake(game, s, inp, dt);
  }

  // 2. rebuild the spatial grid
  game.grid = buildGrid(game.snakes);

  // 3. head-vs-body collisions (own body is safe). Collect first, kill after,
  //    so two snakes meeting head-on both die.
  const dead = new Set();
  for (const s of game.snakes) {
    if (!s.alive) { dead.add(s); continue; }
    const hr = snakeRadius(s);
    queryGrid(game.grid, s.x, s.y, e => {
      if (e.owner === s || dead.has(s)) return;
      const dx = e.seg.x - s.x, dy = e.seg.y - s.y;
      const lim = (hr + snakeRadius(e.owner)) * 0.8;
      if (dx * dx + dy * dy < lim * lim) dead.add(s);
    });
  }

  // 4. remove the dead, drop their food, replace dead bots, tell the server about dead humans
  if (dead.size) {
    for (const s of dead) {
      killSnake(game, s);
      if (s.isBot) spawnBot(game);
    }
    game.snakes = game.snakes.filter(s => s.alive);
    if (game.onDeath) for (const s of dead) if (!s.isBot) game.onDeath(s);
  }

  // 5. top pellets back up
  while (game.food.length < FOOD_COUNT) game.food.push(makeFood());
}

module.exports = {
  WORLD_RADIUS, TICK, newGame, step, spawnPlayer, removeSnake, snakeRadius, snakeSpacing,
};
