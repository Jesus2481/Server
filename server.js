'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
// 32 символа (без I, O, 0, 1) — 256 % 32 == 0, поэтому выбор без смещения
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;
const MAX_TEXT = 2000;
const MAX_NAME = 24;
const MAX_HISTORY = 1000;          // сообщений на сессию
const ABANDONED_TTL = 30 * 60e3;   // сессия без онлайн-участников
const IDLE_TTL = 24 * 3600e3;      // сессия без активности

/** @type {Map<string, any>} Хранилище в памяти (см. README — ограничения) */
const sessions = new Map();

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (_req, res) => res.send('ok'));
app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').slice(0, 300);
  if (!text) return res.status(400).end();
  try {
    const svg = await QRCode.toString(text, { type: 'svg', margin: 1 });
    res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
  } catch { res.status(500).end(); }
});

const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 10000,   // быстро замечаем «мёртвое» соединение в мобильной сети
  pingTimeout: 10000,
  maxHttpBufferSize: 1e5,
});

const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME) || 'Гость';

function genCode() {
  for (let t = 0; t < 50; t++) {
    const b = crypto.randomBytes(CODE_LEN);
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[b[i] & 31];
    if (!sessions.has(c)) return c;
  }
  return null;
}

const presence = (s) =>
  [...s.members].map(([id, m]) => ({ id, name: m.name, online: m.sockets.size > 0 }));
const emitPresence = (s) => io.to(s.code).emit('presence', presence(s));
const online = (s) => [...s.members.values()].some((m) => m.sockets.size > 0);
const sessionOf = (socket) => sessions.get(socket.data.code);

function detach(socket, forget) {
  const s = sessionOf(socket);
  const { code, userId } = socket.data;
  if (code) socket.leave(code);
  socket.data = {};
  if (!s) return;
  const m = s.members.get(userId);
  if (m) {
    m.sockets.delete(socket.id);
    if (forget && m.sockets.size === 0) s.members.delete(userId);
  }
  if (!online(s)) s.emptySince = Date.now();
  emitPresence(s);
}

// простейший лимит: не более 10 сообщений за 5 секунд на сокет
function limited(socket) {
  const now = Date.now();
  const a = (socket.data.hits = (socket.data.hits || []).filter((t) => now - t < 5000));
  if (a.length >= 10) return true;
  a.push(now);
  return false;
}

io.on('connection', (socket) => {
  socket.data = {};

  socket.on('create', (p, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const code = genCode();
    if (!code) return reply({ ok: false, error: 'busy' });
    sessions.set(code, {
      code, ownerId: String((p && p.userId) || '').slice(0, 64),
      messages: [], byId: new Map(), seq: 0, members: new Map(),
      lastActivity: Date.now(), emptySince: Date.now(),
    });
    console.log(`[create] ${code}`);
    reply({ ok: true, code });
  });

  // Вход и повторный вход после обрыва: клиент присылает lastSeq и получает пропущенное
  socket.on('join', (p, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    p = p || {};
    const s = sessions.get(normCode(p.code));
    if (!s) return reply({ ok: false, error: 'not_found' });
    const userId = String(p.userId || '').slice(0, 64);
    if (!userId) return reply({ ok: false, error: 'bad_request' });
    if (socket.data.code && socket.data.code !== s.code) detach(socket, true);

    let m = s.members.get(userId);
    if (!m) s.members.set(userId, (m = { name: '', sockets: new Set() }));
    m.name = cleanName(p.name);
    m.sockets.add(socket.id);
    socket.join(s.code);
    socket.data = { code: s.code, userId };
    s.emptySince = null;
    s.lastActivity = Date.now();

    const lastSeq = Number.isInteger(p.lastSeq) ? p.lastSeq : 0;
    console.log(`[join] ${s.code} (${m.name}), онлайн-сокетов: ${m.sockets.size}`);
    reply({
      ok: true, code: s.code, ownerId: s.ownerId, seq: s.seq,
      messages: s.messages.filter((x) => x.seq > lastSeq),
      members: presence(s),
    });
    emitPresence(s);
  });

  socket.on('message', (p, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const s = sessionOf(socket);
    if (!s) return reply({ ok: false, error: 'not_in_session' });
    const text = String((p && p.text) || '').trim().slice(0, MAX_TEXT);
    const id = String((p && p.id) || '').slice(0, 64);
    if (!text || !id) return reply({ ok: false, error: 'bad_request' });
    const dup = s.byId.get(id);                       // повторная отправка после обрыва
    if (dup) return reply({ ok: true, seq: dup.seq, ts: dup.ts });
    if (limited(socket)) return reply({ ok: false, error: 'rate_limit' });

    const { userId } = socket.data;
    const msg = { seq: ++s.seq, id, userId, name: s.members.get(userId).name, text, ts: Date.now() };
    s.messages.push(msg);
    s.byId.set(id, msg);
    if (s.messages.length > MAX_HISTORY) s.byId.delete(s.messages.shift().id);
    s.lastActivity = msg.ts;
    io.to(s.code).emit('message', msg);
    reply({ ok: true, seq: msg.seq, ts: msg.ts });
  });

  socket.on('clear', (_p, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const s = sessionOf(socket);
    if (!s || s.ownerId !== socket.data.userId) return reply({ ok: false, error: 'forbidden' });
    s.messages = []; s.byId.clear();
    io.to(s.code).emit('cleared', { seq: s.seq });
    reply({ ok: true });
  });

  socket.on('close', (_p, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const s = sessionOf(socket);
    if (!s || s.ownerId !== socket.data.userId) return reply({ ok: false, error: 'forbidden' });
    sessions.delete(s.code);
    io.to(s.code).emit('closed');
    io.in(s.code).socketsLeave(s.code);
    reply({ ok: true });
  });

  socket.on('leave', (_p, ack) => {
    detach(socket, true);
    if (typeof ack === 'function') ack({ ok: true });
  });

  socket.on('disconnect', () => detach(socket, false));
});

setInterval(() => {
  const now = Date.now();
  for (const [code, s] of sessions) {
    const abandoned = s.emptySince && now - s.emptySince > ABANDONED_TTL;
    if (abandoned || now - s.lastActivity > IDLE_TTL) sessions.delete(code);
  }
}, 60e3).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || [])
      if (i.family === 'IPv4' && !i.internal) console.log(`В локальной сети:  http://${i.address}:${PORT}`);
});
