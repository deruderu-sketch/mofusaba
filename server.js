const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = 3000;

// ======== Save Data Storage ========
const SAVES_FILE = path.join(__dirname, 'saves.json');
let playerSaves = {};
try {
  const raw = fs.readFileSync(SAVES_FILE, 'utf8');
  playerSaves = JSON.parse(raw);
} catch (e) { playerSaves = {}; }

function writeSavesFile() {
  fs.writeFile(SAVES_FILE, JSON.stringify(playerSaves), (err) => {
    if (err) console.error('saves.json write error:', err);
  });
}
const FPS = 60;
const BROADCAST_INTERVAL = 3; // every 3 frames (~20Hz)

// ======== HTTP Server ========
const server = http.createServer((req, res) => {
  const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  };

  // ---- Save Data API ----
  if (req.url.startsWith('/api/save')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      res.end();
      return;
    }
    const urlObj = new URL(req.url, 'http://localhost');
    const id = urlObj.searchParams.get('id');

    if (req.method === 'GET') {
      if (!id || !/^[A-Z0-9]{8}$/.test(id)) {
        res.writeHead(400, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid id' }));
        return;
      }
      const data = playerSaves[id] || null;
      res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
      return;
    }

    if (req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const { id: pid, data } = JSON.parse(body);
          if (!pid || !/^[A-Z0-9]{8}$/.test(pid) || !data) {
            res.writeHead(400, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid payload' }));
            return;
          }
          playerSaves[pid] = data;
          writeSavesFile();
          res.writeHead(200, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { ...CORS_HEADERS, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad json' }));
        }
      });
      return;
    }
  }

  // ---- Static File Server ----
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(__dirname, filePath);
  const ext = path.extname(filePath);
  const contentTypes = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
  };
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': contentTypes[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

// ======== WebSocket Server ========
const wss = new WebSocketServer({ server });

// ======== Room Management ========
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

function createRoom(ws) {
  const code = generateRoomCode();
  const playerId = 'p1';
  const room = {
    code,
    players: [{ ws, id: playerId, x: 0, y: 0, skin: 'cat', ready: false, score: 0, alive: true }],
    gameRunning: false,
    gameLoop: null,
    frameCount: 0,
    obstacles: [],
    obstacleIdCounter: 0,
    boss: null,
    gameTime: 0,
    nextMiniBoss: 20 * FPS,
    nextBigBoss: 60 * FPS,
    difficulty: 'normal',
    speed: 1.2,
    difficultyLevel: 0,
    spawnTimer: 0,
    spawnInterval: 90
  };
  rooms.set(code, room);
  ws._roomCode = code;
  ws._playerId = playerId;
  ws.send(JSON.stringify({
    type: 'room_created',
    roomCode: code,
    playerId,
    players: room.players.map(p => ({ id: p.id, ready: p.ready }))
  }));
}

function joinRoom(ws, code) {
  const room = rooms.get(code);
  if (!room) {
    ws.send(JSON.stringify({ type: 'error', message: 'ルームが見つかりません' }));
    return;
  }
  if (room.players.length >= 2) {
    ws.send(JSON.stringify({ type: 'error', message: 'ルームが満員です' }));
    return;
  }
  if (room.gameRunning) {
    ws.send(JSON.stringify({ type: 'error', message: 'ゲーム進行中です' }));
    return;
  }
  const playerId = 'p2';
  room.players.push({ ws, id: playerId, x: 0, y: 0, skin: 'cat', ready: false, score: 0, alive: true });
  ws._roomCode = code;
  ws._playerId = playerId;
  ws.send(JSON.stringify({
    type: 'room_joined',
    roomCode: code,
    playerId,
    players: room.players.map(p => ({ id: p.id, ready: p.ready }))
  }));
  broadcast(room, {
    type: 'player_joined',
    players: room.players.map(p => ({ id: p.id, ready: p.ready }))
  }, ws);
}

function leaveRoom(ws) {
  const code = ws._roomCode;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;
  room.players = room.players.filter(p => p.ws !== ws);
  if (room.players.length === 0) {
    stopGameLoop(room);
    rooms.delete(code);
  } else {
    if (room.gameRunning) {
      stopGameLoop(room);
      room.gameRunning = false;
      broadcast(room, { type: 'game_over', reason: 'player_left' });
    }
    broadcast(room, {
      type: 'player_left',
      players: room.players.map(p => ({ id: p.id, ready: p.ready }))
    });
  }
  ws._roomCode = null;
  ws._playerId = null;
}

function broadcast(room, msg, exclude) {
  const data = JSON.stringify(msg);
  for (const p of room.players) {
    if (p.ws !== exclude && p.ws.readyState === 1) {
      p.ws.send(data);
    }
  }
}

function broadcastAll(room, msg) {
  const data = JSON.stringify(msg);
  for (const p of room.players) {
    if (p.ws.readyState === 1) p.ws.send(data);
  }
}

// ======== Difficulty Config (mirrors client) ========
const DIFFICULTY = {
  easy: { initSpeed: 0.8, speedRandom: 0.4, diffRate: 0.001, speedScale: 0.2, initSpawn: 120, minSpawn: 50, spawnScale: 0.8, bossHpMul: 0.7 },
  normal: { initSpeed: 1.2, speedRandom: 0.8, diffRate: 0.0015, speedScale: 0.35, initSpawn: 90, minSpawn: 35, spawnScale: 1.3, bossHpMul: 1.0 },
  hard: { initSpeed: 2.0, speedRandom: 1.2, diffRate: 0.003, speedScale: 0.5, initSpawn: 60, minSpawn: 20, spawnScale: 1.8, bossHpMul: 1.4 }
};
const CUTE_COLORS = ['#ff8fab', '#ffc4d6', '#c8b6ff', '#b8e0d2', '#ffb5a7', '#fcd5ce', '#d8bbff', '#a2d2ff', '#ffcfd2'];
const BASE_W = 400;

// ======== Server Game Loop ========
function startGameLoop(room) {
  const diff = DIFFICULTY[room.difficulty] || DIFFICULTY.normal;
  room.speed = diff.initSpeed;
  room.difficultyLevel = 0;
  room.spawnTimer = 0;
  room.spawnInterval = diff.initSpawn;
  room.gameTime = 0;
  room.nextMiniBoss = 20 * FPS;
  room.nextBigBoss = 60 * FPS;
  room.obstacles = [];
  room.obstacleIdCounter = 0;
  room.boss = null;
  room.gameRunning = true;
  room.frameCount = 0;
  for (const p of room.players) { p.alive = true; p.score = 0; }

  room.gameLoop = setInterval(() => {
    if (!room.gameRunning) return;
    serverUpdate(room);
    room.frameCount++;
    if (room.frameCount % BROADCAST_INTERVAL === 0) {
      broadcastState(room);
    }
  }, 1000 / FPS);
}

function stopGameLoop(room) {
  if (room.gameLoop) {
    clearInterval(room.gameLoop);
    room.gameLoop = null;
  }
}

function serverUpdate(room) {
  const diff = DIFFICULTY[room.difficulty] || DIFFICULTY.normal;
  room.gameTime++;
  room.difficultyLevel += diff.diffRate;
  room.speed = diff.initSpeed + room.difficultyLevel * diff.speedScale;
  room.spawnInterval = Math.max(diff.minSpawn, diff.initSpawn - room.difficultyLevel * diff.spawnScale);

  // Spawn obstacles
  room.spawnTimer++;
  const si = room.boss ? room.spawnInterval * 2 : room.spawnInterval;
  if (room.spawnTimer >= si) {
    spawnServerObstacle(room);
    room.spawnTimer = 0;
  }

  // Boss spawning
  if (!room.boss) {
    if (room.gameTime >= room.nextBigBoss) {
      spawnServerBoss(room, true);
      room.nextBigBoss = room.gameTime + 60 * FPS;
      room.nextMiniBoss = room.gameTime + 20 * FPS;
    } else if (room.gameTime >= room.nextMiniBoss) {
      spawnServerBoss(room, false);
      room.nextMiniBoss = room.gameTime + 20 * FPS;
    }
  }

  // Update boss
  if (room.boss) {
    updateServerBoss(room);
  }

  // Move obstacles
  for (let i = room.obstacles.length - 1; i >= 0; i--) {
    const o = room.obstacles[i];
    o.y += o.speed;
    if (o.vx) o.x += o.vx;
    if (o.y > 1200 || o.x < -100 || o.x > BASE_W + 100) {
      room.obstacles.splice(i, 1);
    }
  }

  // Collision detection for each player
  for (const p of room.players) {
    if (!p.alive) continue;
    const px = p.x, py = p.y, pw = 36, ph = 36;
    for (const o of room.obstacles) {
      const s = 4;
      if (px + s < o.x + o.w && px + pw - s > o.x && py + s < o.y + o.h && py + ph - s > o.y) {
        p.alive = false;
        broadcastAll(room, { type: 'player_died', playerId: p.id });
        break;
      }
    }
  }

  // Check if all players dead
  if (room.players.every(p => !p.alive)) {
    room.gameRunning = false;
    stopGameLoop(room);
    broadcastAll(room, { type: 'game_over', scores: room.players.map(p => ({ id: p.id, score: p.score })) });
  }
}

function spawnServerObstacle(room) {
  const timeSec = room.gameTime / FPS;
  const id = room.obstacleIdCounter++;
  // 装甲敵: 15秒以降、15-25%
  if (timeSec >= 15 && Math.random() < (0.15 + Math.min(timeSec - 15, 60) * 0.001)) {
    const w = 35 + Math.random() * 40, h = 30 + Math.random() * 15;
    const x = Math.random() * (BASE_W - w);
    const s = room.speed * (0.35 + Math.random() * 0.35);
    const obstacle = { id, x, y: -h, w, h, speed: s, color: '#aab0bb', face: Math.floor(Math.random() * 3), vx: 0, hp: 3, maxHp: 3, enemyType: 'armored' };
    room.obstacles.push(obstacle);
    broadcastAll(room, { type: 'spawn_obstacle', ...obstacle });
    return;
  }
  // 群れ敵: 10秒以降、20%
  if (timeSec >= 10 && Math.random() < 0.2) {
    const count = 4 + Math.floor(Math.random() * 2);
    for (let k = 0; k < count; k++) {
      const sid = room.obstacleIdCounter++;
      const x = Math.random() * (BASE_W - 14);
      const s = room.speed * (1.1 + Math.random() * 0.4);
      const color = CUTE_COLORS[Math.floor(Math.random() * CUTE_COLORS.length)];
      const obstacle = { id: sid, x, y: -14 - k * 18, w: 14, h: 14, speed: s, color, face: Math.floor(Math.random() * 3), vx: 0, hp: 1, maxHp: 1, enemyType: 'swarm' };
      room.obstacles.push(obstacle);
      broadcastAll(room, { type: 'spawn_obstacle', ...obstacle });
    }
    return;
  }
  const w = 22 + Math.random() * 60;
  const h = 22 + Math.random() * 20;
  const x = Math.random() * (BASE_W - w);
  const s = room.speed * (0.5 + Math.random());
  const color = CUTE_COLORS[Math.floor(Math.random() * CUTE_COLORS.length)];
  const face = Math.floor(Math.random() * 3);
  const obstacle = { id, x, y: -h, w, h, speed: s, color, face, vx: 0, hp: 1, maxHp: 1, enemyType: 'normal' };
  room.obstacles.push(obstacle);
  broadcastAll(room, { type: 'spawn_obstacle', ...obstacle });
}

function spawnServerBoss(room, isBig) {
  const diff = DIFFICULTY[room.difficulty] || DIFFICULTY.normal;
  const hp = Math.floor((isBig ? 600 : 250) * diff.bossHpMul);
  const w = isBig ? 100 : 64, h = isBig ? 80 : 50;
  room.boss = {
    x: BASE_W / 2 - w / 2, y: -h - 10, w, h,
    targetY: 50, hp, maxHp: hp, isBig,
    moveDir: 1, moveSpeed: isBig ? 0.6 : 0.8,
    shootTimer: 0, shootInterval: isBig ? 25 : 40,
    patternTimer: 0
  };
  broadcastAll(room, { type: 'spawn_boss', isBig, hp, maxHp: hp });
}

function updateServerBoss(room) {
  const b = room.boss;
  if (!b) return;
  if (b.y < b.targetY) { b.y += 0.8; return; }
  b.x += b.moveDir * b.moveSpeed;
  if (b.x <= 10) b.moveDir = 1;
  if (b.x + b.w >= BASE_W - 10) b.moveDir = -1;
  b.hp -= (b.isBig ? 0.12 : 0.15);
  b.shootTimer++;
  b.patternTimer++;

  const cx = b.x + b.w / 2, bottom = b.y + b.h;
  if (b.isBig) {
    if (b.shootTimer >= b.shootInterval * 2) {
      b.shootTimer = 0;
      const c = 2 + Math.floor(Math.random() * 2);
      for (let i = 0; i < c; i++) {
        const a = -0.4 + (0.8 * i / Math.max(c - 1, 1));
        spawnBossObstacle(room, cx + a * 30, bottom, 1.5 + Math.random() * 0.8, a, b.isBig);
      }
    }
    if (b.patternTimer % (3 * FPS) === 0) {
      for (let i = 0; i < 2; i++) {
        const rx = b.x + Math.random() * b.w;
        spawnBossObstacle(room, rx, bottom, 1 + Math.random() * 1.2, (Math.random() - 0.5), b.isBig);
      }
    }
  } else {
    if (b.shootTimer >= b.shootInterval * 2) {
      b.shootTimer = 0;
      for (let i = -1; i <= 1; i += 2) {
        spawnBossObstacle(room, cx + i * 20, bottom, 1.2 + Math.random() * 0.5, i * 0.25, b.isBig);
      }
    }
    if (b.patternTimer % (4 * FPS) === 0) {
      for (let i = 0; i < 2; i++) {
        spawnBossObstacle(room, cx, bottom, 0.8 + Math.random() * 0.8, (Math.random() - 0.5) * 1.2, b.isBig);
      }
    }
  }

  // Broadcast boss position periodically
  if (room.frameCount % BROADCAST_INTERVAL === 0) {
    broadcastAll(room, { type: 'boss_update', hp: b.hp, x: b.x, y: b.y });
  }

  if (b.hp <= 0) {
    broadcastAll(room, { type: 'boss_defeated', isBig: b.isBig });
    room.boss = null;
  }
}

function spawnBossObstacle(room, bx, by, spd, angle, isBig) {
  const w = 20 + Math.random() * 16;
  const h = 20 + Math.random() * 8;
  const id = room.obstacleIdCounter++;
  const color = isBig ? '#ff6b8a' : '#ffaa70';
  const obstacle = { id, x: bx - w / 2, y: by, w, h, speed: spd, vx: Math.sin(angle) * spd * 0.5, color, face: 3 };
  room.obstacles.push(obstacle);
  broadcastAll(room, { type: 'spawn_obstacle', ...obstacle });
}

function broadcastState(room) {
  for (const p of room.players) {
    if (p.ws.readyState !== 1) continue;
    const other = room.players.find(op => op !== p);
    const msg = {
      type: 'state',
      otherPlayer: other ? { x: other.x, y: other.y, skin: other.skin } : null,
      score: other ? other.score : 0
    };
    p.ws.send(JSON.stringify(msg));
  }
}

// ======== WebSocket Connection Handler ========
wss.on('connection', (ws) => {
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }

    switch (msg.type) {
      case 'create_room':
        createRoom(ws);
        break;
      case 'join_room':
        joinRoom(ws, (msg.roomCode || '').toUpperCase());
        break;
      case 'leave_room':
        leaveRoom(ws);
        break;
      case 'ready': {
        const room = rooms.get(ws._roomCode);
        if (!room) break;
        const player = room.players.find(p => p.ws === ws);
        if (player) player.ready = msg.ready;
        broadcastAll(room, {
          type: 'player_update',
          players: room.players.map(p => ({ id: p.id, ready: p.ready }))
        });
        // Check if all players ready (need at least 2)
        if (room.players.length === 2 && room.players.every(p => p.ready) && !room.gameRunning) {
          room.difficulty = 'normal';
          broadcastAll(room, { type: 'game_start', difficulty: room.difficulty });
          setTimeout(() => startGameLoop(room), 500);
        }
        break;
      }
      case 'player_move': {
        const room = rooms.get(ws._roomCode);
        if (!room) break;
        const player = room.players.find(p => p.ws === ws);
        if (player) {
          player.x = msg.x;
          player.y = msg.y;
          if (msg.skin) player.skin = msg.skin;
        }
        break;
      }
      case 'bullet_hit_boss': {
        const room = rooms.get(ws._roomCode);
        if (!room || !room.boss) break;
        room.boss.hp -= (msg.damage || 10);
        break;
      }
      case 'player_died': {
        const room = rooms.get(ws._roomCode);
        if (!room) break;
        const player = room.players.find(p => p.ws === ws);
        if (player) {
          player.alive = false;
          player.score = msg.score || 0;
        }
        broadcast(room, { type: 'player_died', playerId: ws._playerId }, ws);
        break;
      }
    }
  });

  ws.on('close', () => {
    leaveRoom(ws);
  });
});

// ======== Start Server ========
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Game server running at http://localhost:${PORT}`);
  // Show LAN IP so smartphones on the same Wi-Fi can connect
  const os = require('os');
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`スマホからアクセス → http://${net.address}:${PORT}`);
      }
    }
  }
});
