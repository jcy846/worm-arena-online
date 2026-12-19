'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e5,
  pingInterval: 25000,
  pingTimeout: 20000
});

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 20;
const WORLD = { width: 3600, height: 2600 };
const TICK_MS = 1000 / 30;
const SNAPSHOT_MS = 50;
const SEGMENT_GAP = 9;
const START_SEGMENTS = 24;
const FOOD_TARGET = 360;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, players: players.size, maxPlayers: MAX_PLAYERS }));

const players = new Map();
let foods = [];
let foodId = 1;

function rand(min, max) { return min + Math.random() * (max - min); }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function distanceSq(a, b) { const dx = a.x - b.x; const dy = a.y - b.y; return dx * dx + dy * dy; }
function randomColor() {
  const palette = ['#49d7ff', '#ff6b8a', '#8c7bff', '#ffbd4a', '#5ee6a8', '#ff8b4d', '#f07cff', '#b5e65c', '#65a7ff', '#ff6fda'];
  return palette[Math.floor(Math.random() * palette.length)];
}

function makeFood(x = rand(35, WORLD.width - 35), y = rand(35, WORLD.height - 35), value = 1) {
  return {
    id: foodId++,
    x: clamp(x, 16, WORLD.width - 16),
    y: clamp(y, 16, WORLD.height - 16),
    r: rand(4, 7),
    value,
    color: ['#6df5ff', '#a7ff83', '#ffd66b', '#ff91df', '#a99aff'][Math.floor(Math.random() * 5)]
  };
}

for (let i = 0; i < FOOD_TARGET; i++) foods.push(makeFood());

function makeBody(x, y, angle, length = START_SEGMENTS) {
  const body = [];
  for (let i = 0; i < length; i++) {
    body.push({ x: x - Math.cos(angle) * i * SEGMENT_GAP, y: y - Math.sin(angle) * i * SEGMENT_GAP });
  }
  return body;
}

function spawnPlayer(socketId, name, previous = null) {
  let x = rand(250, WORLD.width - 250);
  let y = rand(250, WORLD.height - 250);
  // Try to avoid spawning directly on top of another player's head.
  for (let attempt = 0; attempt < 35; attempt++) {
    const tooClose = [...players.values()].some(p => p.alive && (p.x - x) ** 2 + (p.y - y) ** 2 < 300 ** 2);
    if (!tooClose) break;
    x = rand(250, WORLD.width - 250);
    y = rand(250, WORLD.height - 250);
  }
  const angle = rand(-Math.PI, Math.PI);
  return {
    id: socketId,
    name,
    color: previous?.color || randomColor(),
    x, y, angle, targetAngle: angle,
    body: makeBody(x, y, angle, START_SEGMENTS),
    alive: true,
    score: previous?.score || 0,
    bestMass: previous?.bestMass || START_SEGMENTS,
    mass: START_SEGMENTS,
    boost: false,
    boostEnergy: 100,
    lastInput: 0,
    lastBoostTrim: 0,
    respawnAt: 0
  };
}

function cleanName(value) {
  const name = String(value || '플레이어').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, 12);
  return name || '플레이어';
}

function killPlayer(p, reason = '충돌') {
  if (!p.alive) return;
  p.alive = false;
  p.respawnAt = Date.now() + 2300;
  // Convert some of the lost body into collectible food.
  const dropCount = Math.min(32, Math.max(12, Math.floor(p.mass * 0.75)));
  for (let i = 0; i < dropCount; i++) {
    const point = p.body[Math.min(p.body.length - 1, Math.floor(i / dropCount * p.body.length))] || { x: p.x, y: p.y };
    foods.push(makeFood(point.x + rand(-28, 28), point.y + rand(-28, 28), 1));
  }
  io.emit('notice', { text: `${p.name} 지렁이가 ${reason}!`, tone: 'normal' });
}

io.on('connection', socket => {
  socket.on('join', payload => {
    if (players.has(socket.id)) return;
    if (players.size >= MAX_PLAYERS) {
      socket.emit('joinError', '현재 맵이 가득 찼어요. 최대 20명까지 참가할 수 있어요.');
      socket.disconnect(true);
      return;
    }
    const name = cleanName(payload && payload.name);
    const player = spawnPlayer(socket.id, name);
    players.set(socket.id, player);
    socket.emit('welcome', { id: socket.id, world: WORLD, maxPlayers: MAX_PLAYERS, playerCount: players.size });
    io.emit('notice', { text: `${name} 참가!`, tone: 'good' });
  });

  socket.on('input', input => {
    const p = players.get(socket.id);
    if (!p || !p.alive || !input || typeof input !== 'object') return;
    const now = Date.now();
    if (now - p.lastInput < 20) return;
    p.lastInput = now;
    const angle = Number(input.angle);
    if (Number.isFinite(angle)) p.targetAngle = angle;
    p.boost = Boolean(input.boost);
  });

  socket.on('disconnect', () => {
    const p = players.get(socket.id);
    if (p) {
      players.delete(socket.id);
      io.emit('notice', { text: `${p.name} 퇴장`, tone: 'normal' });
    }
  });
});

function normalizeAngle(a) {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function updatePlayer(p, dt, now) {
  if (!p.alive) {
    if (now >= p.respawnAt) {
      const fresh = spawnPlayer(p.id, p.name, p);
      players.set(p.id, fresh);
      io.emit('notice', { text: `${p.name} 재출발!`, tone: 'good' });
    }
    return;
  }

  const turn = normalizeAngle(p.targetAngle - p.angle);
  const maxTurn = 4.4 * dt;
  p.angle += clamp(turn, -maxTurn, maxTurn);

  const boosting = p.boost && p.boostEnergy > 0;
  const speed = boosting ? 245 : 158;
  if (boosting) p.boostEnergy = Math.max(0, p.boostEnergy - 31 * dt);
  else p.boostEnergy = Math.min(100, p.boostEnergy + 17 * dt);

  p.x += Math.cos(p.angle) * speed * dt;
  p.y += Math.sin(p.angle) * speed * dt;

  if (p.x < 14 || p.y < 14 || p.x > WORLD.width - 14 || p.y > WORLD.height - 14) {
    killPlayer(p, '맵 경계에 부딪혔어요');
    return;
  }

  p.body[0] = { x: p.x, y: p.y };
  for (let i = 1; i < p.body.length; i++) {
    const prev = p.body[i - 1];
    const point = p.body[i];
    const dx = prev.x - point.x;
    const dy = prev.y - point.y;
    const d = Math.hypot(dx, dy);
    if (d > SEGMENT_GAP) {
      const move = d - SEGMENT_GAP;
      point.x += (dx / d) * move;
      point.y += (dy / d) * move;
    }
  }

  // Small, occasional growth trim when boosting keeps the speed boost meaningful.
  if (boosting && p.body.length > START_SEGMENTS + 2 && now - p.lastBoostTrim > 420) {
    p.body.pop();
    p.mass = Math.max(START_SEGMENTS, p.mass - 1);
    p.lastBoostTrim = now;
  }
}

function handleFood() {
  if (foods.length < FOOD_TARGET) {
    const missing = Math.min(FOOD_TARGET - foods.length, 4);
    for (let i = 0; i < missing; i++) foods.push(makeFood());
  }
  for (const p of players.values()) {
    if (!p.alive) continue;
    for (let i = foods.length - 1; i >= 0; i--) {
      const f = foods[i];
      const reach = 15 + f.r;
      if ((p.x - f.x) ** 2 + (p.y - f.y) ** 2 < reach * reach) {
        foods.splice(i, 1);
        p.score += 10 * f.value;
        p.mass += f.value;
        p.bestMass = Math.max(p.bestMass, p.mass);
        const growBy = Math.min(3, Math.max(1, Math.round(f.value)));
        const tail = p.body[p.body.length - 1] || { x: p.x, y: p.y };
        for (let n = 0; n < growBy; n++) p.body.push({ x: tail.x, y: tail.y });
      }
    }
  }
}

function handleCollisions() {
  const list = [...players.values()].filter(p => p.alive);
  const dead = new Map();

  for (const p of list) {
    // Hitting your own tail is also dangerous, but the near-head area is safe.
    for (let i = 14; i < p.body.length; i += 2) {
      const b = p.body[i];
      if ((p.x - b.x) ** 2 + (p.y - b.y) ** 2 < 13 ** 2) {
        dead.set(p.id, '자기 몸과 충돌했어요');
        break;
      }
    }
    if (dead.has(p.id)) continue;

    for (const other of list) {
      if (other.id === p.id || dead.has(p.id)) continue;
      // Head-to-head collisions are decided by mass; equal-sized snakes both pop.
      const headDistance = (p.x - other.x) ** 2 + (p.y - other.y) ** 2;
      if (headDistance < 19 ** 2) {
        if (p.mass > other.mass + 2) dead.set(other.id, `${p.name}에게 밀렸어요`);
        else if (other.mass > p.mass + 2) dead.set(p.id, `${other.name}에게 밀렸어요`);
        else {
          dead.set(p.id, '정면 충돌했어요');
          dead.set(other.id, '정면 충돌했어요');
        }
        continue;
      }
      // The head may not touch another snake's body.
      const body = other.body;
      for (let i = 5; i < body.length; i += 2) {
        const b = body[i];
        if ((p.x - b.x) ** 2 + (p.y - b.y) ** 2 < 15 ** 2) {
          dead.set(p.id, `${other.name}의 몸에 부딪혔어요`);
          break;
        }
      }
    }
  }
  for (const [id, reason] of dead) {
    const p = players.get(id);
    if (p) killPlayer(p, reason);
  }
}

let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.06, (now - lastTick) / 1000);
  lastTick = now;
  for (const p of players.values()) updatePlayer(p, dt, now);
  handleFood();
  handleCollisions();
  if (foods.length > 520) foods.splice(0, foods.length - 520);
}, TICK_MS);

setInterval(() => {
  const snapshot = {
    world: WORLD,
    playerCount: players.size,
    maxPlayers: MAX_PLAYERS,
    foods,
    players: [...players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, x: p.x, y: p.y, angle: p.angle,
      body: p.body, alive: p.alive, score: p.score, mass: p.mass,
      boostEnergy: p.boostEnergy, respawnAt: p.respawnAt
    })),
    leaderboard: [...players.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 7)
      .map(p => ({ id: p.id, name: p.name, score: p.score, color: p.color }))
  };
  io.emit('state', snapshot);
}, SNAPSHOT_MS);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Worm Arena listening on ${PORT}`);
});
