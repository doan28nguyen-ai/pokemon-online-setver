import express from 'express';
import http from 'http';
import cors from 'cors';
import { Server } from 'socket.io';

const app = express();
app.use(cors({ origin: true }));
app.get('/health', (_req, res) => res.json({ ok: true, service: 'pokemon-online-room-server', protocol: 3 }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, methods: ['GET', 'POST'] },
  pingInterval: 5000,
  pingTimeout: 7000,
  maxHttpBufferSize: 1e5,
});

const rooms = new Map();
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const allowedPokemon = new Set(['charizard', 'garchomp', 'steelix', 'giratina', 'gengar', 'kyogre', 'rayquaza', 'chandelure']);
const allowedMaps = new Set(['stadium2', 'stadium', 'ice', 'volcano', 'forest', 'cave']);

function makeCode() {
  let code;
  do code = Array.from({ length: 6 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');
  while (rooms.has(code));
  return code;
}
function cleanPick(value, allowed, fallback) {
  const v = String(value || '').toLowerCase();
  return allowed.has(v) ? v : fallback;
}
function playerList(room) {
  return [...room.players.values()].sort((a, b) => a.seat - b.seat).map(p => ({ seat: p.seat, pokemon: p.pokemon, map: p.map }));
}
function sendRoomReady(room) {
  if (room.players.size !== 2 || room.started || room.full) return;
  room.full = true;
  const players = playerList(room);
  for (const id of room.players.keys()) io.to(id).emit('room:ready', { code: room.code, players });
}
function leaveRoom(socket, disconnected = false) {
  const code = socket.data.roomCode;
  if (!code) return;
  socket.data.roomCode = null;
  const room = rooms.get(code);
  if (!room) return;
  room.players.delete(socket.id);
  if (room.players.size === 0) { rooms.delete(code); return; }
  // Before the match starts, keep the host's room alive so another guest can join.
  if (!room.started) {
    const remaining = [...room.players.entries()][0];
    if (remaining && remaining[1].seat === 0) {
      room.full = false;
      io.to(remaining[0]).emit('room:player-left', { code });
      return;
    }
  }
  for (const id of room.players.keys()) {
    io.to(id).emit(disconnected ? 'room:opponent-disconnected' : 'room:opponent-left', { code });
    const peer = io.sockets.sockets.get(id);
    if (peer) peer.data.roomCode = null;
  }
  // A started match is one-shot; if its player leaves, release the room code.
  rooms.delete(code);
}
function rateLimit(socket, key, maxPerSecond) {
  const now = Date.now();
  const bucket = socket.data.rate?.[key] || { start: now, count: 0 };
  if (now - bucket.start >= 1000) { bucket.start = now; bucket.count = 0; }
  bucket.count++;
  socket.data.rate ||= {};
  socket.data.rate[key] = bucket;
  return bucket.count <= maxPerSecond;
}
function opponentId(room, socketId) {
  for (const id of room.players.keys()) if (id !== socketId) return id;
  return null;
}

io.on('connection', socket => {
  socket.data.roomCode = null;
  socket.data.rate = {};

  socket.on('room:create', (selection = {}) => {
    if (socket.data.roomCode) return socket.emit('room:error', { message: 'Bạn đang ở trong một phòng khác.' });
    const code = makeCode();
    const room = { code, players: new Map(), started: false, closed: false, createdAt: Date.now() };
    room.players.set(socket.id, {
      seat: 0,
      pokemon: cleanPick(selection.pokemon, allowedPokemon, 'giratina'),
      map: cleanPick(selection.map, allowedMaps, 'stadium2'),
    });
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.join(code);
    socket.emit('room:created', { code, capacity: 2 });
  });

  socket.on('room:join', (payload = {}) => {
    const code = String(payload.code || '').toUpperCase();
    const room = rooms.get(code);
    if (!/^[A-Z0-9]{6}$/.test(code) || !room || room.closed) {
      socket.emit('room:error', { message: 'Không tìm thấy phòng hoặc phòng đã đóng.' }); return;
    }
    if (room.players.size >= 2) { socket.emit('room:error', { message: 'Phòng đã đủ 2 người.' }); return; }
    if (socket.data.roomCode) { socket.emit('room:error', { message: 'Bạn đang ở trong một phòng khác.' }); return; }
    room.players.set(socket.id, {
      seat: 1,
      pokemon: cleanPick(payload.pokemon, allowedPokemon, 'giratina'),
      // The room creator chooses the arena; the joining player's map is intentionally ignored.
      map: room.players.get([...room.players.keys()][0])?.map || 'stadium2',
    });
    socket.data.roomCode = code;
    socket.join(code);
    socket.emit('room:joined', { code, capacity: 2 });
    sendRoomReady(room);
  });

  socket.on('room:start', (ack) => {
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room || !room.full || room.started) {
      const message = 'Phòng chưa đủ 2 người hoặc trận đã bắt đầu.';
      socket.emit('room:error', { message }); if (typeof ack === 'function') ack({ ok: false, message }); return;
    }
    const hostId = [...room.players.entries()].find(([, p]) => p.seat === 0)?.[0];
    if (hostId !== socket.id) {
      const message = 'Chỉ chủ phòng mới có thể bắt đầu trận.';
      socket.emit('room:error', { message }); if (typeof ack === 'function') ack({ ok: false, message }); return;
    }
    room.started = true;
    const players = playerList(room);
    for (const id of room.players.keys()) io.to(id).emit('room:started', { code: room.code, players });
    if (typeof ack === 'function') ack({ ok: true, code: room.code });
  });

  socket.on('combat:state', payload => {
    if (!rateLimit(socket, 'state', 30)) return;
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room?.started || !payload || typeof payload !== 'object') return;
    // Keep packets bounded and reject malformed coordinates/HP before relaying.
    const f = payload.fighter;
    if (!f || !Number.isFinite(f.x) || !Number.isFinite(f.y) || !Number.isFinite(f.hp) || !Number.isFinite(f.max)) return;
    const safe = JSON.stringify(payload);
    if (safe.length > 24000) return;
    const target = opponentId(room, socket.id);
    if (target) io.to(target).emit('combat:state', payload);
  });

  socket.on('combat:action', payload => {
    if (!rateLimit(socket, 'action', 16)) return;
    const code = socket.data.roomCode;
    const room = code && rooms.get(code);
    if (!room?.started || !payload || !Number.isInteger(payload.index) || payload.index < 0 || payload.index > 5) return;
    if (payload.angle != null && !Number.isFinite(payload.angle)) return;
    const target = opponentId(room, socket.id);
    if (target) io.to(target).emit('combat:action', {
      index: payload.index,
      angle: Number.isFinite(payload.angle) ? payload.angle : 0,
      placement: payload.placement && Number.isFinite(payload.placement.x) && Number.isFinite(payload.placement.y)
        ? { x: payload.placement.x, y: payload.placement.y } : null,
      sentAt: Date.now(),
    });
  });

  socket.on('room:leave', () => leaveRoom(socket, false));
  socket.on('disconnect', () => leaveRoom(socket, true));
});

const port = Number(process.env.PORT || 3000);
server.listen(port, '0.0.0.0', () => console.log(`Pokémon online server listening on ${port}`));
