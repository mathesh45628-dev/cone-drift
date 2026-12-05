// Cone Drift multiplayer relay
// Setup:  npm install ws
// Run:    node server.js          (port 8080, or set PORT=...)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

// Serves the game page at / (put cone-drift-multiplayer.html next to this file)
// and the multiplayer socket on the same port, so one link is all a phone needs.
const PORT = process.env.PORT || 8080;
const httpServer = http.createServer((req, res) => {
  if (req.url === '/' || req.url.startsWith('/?')) {
    fs.readFile(path.join(__dirname, 'cone-drift-multiplayer.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end('Put cone-drift-multiplayer.html next to server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  } else { res.writeHead(404); res.end('Not found'); }
});
const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();
let nextId = 1;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const KINDS = ['cone', 'pick', 'star', 'pwr'];

function newCode() {
  let c;
  do {
    c = '';
    for (let i = 0; i < 4; i++) c += ALPHA[Math.floor(Math.random() * ALPHA.length)];
  } while (rooms.has(c));
  return c;
}
function send(ws, msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }
function broadcast(room, msg, except) {
  for (const p of room.players.values()) if (p !== except) send(p.ws, msg);
}
function sendRoster(room) {
  broadcast(room, {
    type: 'roster',
    host: room.host,
    players: [...room.players.values()].map(p => ({ id: p.id, name: p.name, car: p.car, col: p.col })),
  });
}
function setLook(p, m) {
  p.car = Math.min(9, Math.max(0, m.car | 0));
  p.col = Math.min(7, Math.max(-1, m.col | 0));
}
function joinRoom(p, m) {
  if (m.type !== 'hello') return;
  p.name = String(m.name || 'Driver').slice(0, 14);
  setLook(p, m);
  let room;
  if (m.op === 'create') {
    room = { code: newCode(), host: null, players: new Map(), active: false, round: 0, objs: new Map(), timer: null };
    rooms.set(room.code, room);
  } else {
    room = rooms.get(String(m.code || '').toUpperCase());
    if (!room) return send(p.ws, { type: 'error', msg: 'No room with that code' });
    if (room.active) return send(p.ws, { type: 'error', msg: 'A race is already running' });
    if (room.players.size >= 8) return send(p.ws, { type: 'error', msg: 'Room is full (8 max)' });
  }
  p.room = room;
  room.players.set(p.id, p);
  if (room.host === null) room.host = p.id;
  send(p.ws, { type: 'welcome', id: p.id, code: room.code });
  sendRoster(room);
}
function startRound(room, m) {
  const secs = [30, 60].includes(m.secs) ? m.secs : 30;
  const map = Math.min(5, Math.max(0, m.map | 0));
  room.round++;
  room.active = true;
  room.objs = new Map();
  for (const q of room.players.values()) { q.done = false; q.score = 0; }
  broadcast(room, { type: 'start', round: room.round, seed: Math.floor(Math.random() * 2147483647), secs, map });
  clearTimeout(room.timer);
  room.timer = setTimeout(() => finish(room), (secs + 12) * 1000);
}
// first claim on an object wins; a stale claim gets the current state back
function claim(room, p, m) {
  if (!KINDS.includes(m.k)) return;
  const i = m.i | 0;
  const key = m.k + ':' + i;
  const o = room.objs.get(key) || { gen: 0 };
  const x = typeof m.x === 'number' ? m.x : undefined;
  const z = typeof m.z === 'number' ? m.z : undefined;
  if (m.gen === o.gen) {
    const next = { gen: o.gen + 1, x, z };
    room.objs.set(key, next);
    broadcast(room, { type: 'obj', round: room.round, k: m.k, i, gen: next.gen, by: p.id, x, z });
  } else {
    send(p.ws, { type: 'obj', round: room.round, k: m.k, i, gen: o.gen, by: null, x: o.x, z: o.z });
  }
}
function finish(room) {
  if (!room.active) return;
  room.active = false;
  clearTimeout(room.timer);
  const rows = [...room.players.values()]
    .map(p => ({ name: p.name, score: p.score }))
    .sort((a, b) => b.score - a.score);
  broadcast(room, { type: 'results', rows });
}
function leave(p) {
  const room = p.room;
  if (!room) return;
  p.room = null;
  room.players.delete(p.id);
  if (room.players.size === 0) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.host === p.id) room.host = room.players.keys().next().value;
  sendRoster(room);
  if (room.active && [...room.players.values()].every(q => q.done)) finish(room);
}
function onMessage(p, m) {
  const room = p.room;
  switch (m.type) {
    case 'set':
      setLook(p, m);
      sendRoster(room);
      break;
    case 'start':
      if (room.host === p.id && !room.active) startRound(room, m);
      break;
    case 'pos':
      if (!room.active) break;
      p.score = Number(m.sc) || 0;
      broadcast(room, { type: 'pos', id: p.id, x: +m.x || 0, z: +m.z || 0, h: +m.h || 0, t: +m.t || 0, sc: p.score }, p);
      break;
    case 'claim':
      if (room.active && m.round === room.round) claim(room, p, m);
      break;
    case 'done':
      if (!room.active) break;
      p.done = true;
      p.score = Number(m.score) || 0;
      if ([...room.players.values()].every(q => q.done)) finish(room);
      break;
    case 'leave':
      leave(p);
      break;
  }
}

wss.on('connection', ws => {
  const p = { id: nextId++, ws, name: 'Driver', car: 0, col: -1, score: 0, done: false, room: null };
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (p.room) onMessage(p, m); else joinRoom(p, m);
  });
  ws.on('close', () => leave(p));
});

httpServer.listen(PORT, () => console.log('Cone Drift running on port ' + PORT));
