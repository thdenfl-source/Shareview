#!/usr/bin/env node
'use strict';
/**
 * Shareview — 정적 파일 + 시그널링 서버
 *
 * - 외부 라이브러리 없음: Node.js 18 이상만 있으면 `node server.js` 로 실행됩니다.
 * - 이 서버는 "연결 정보(SDP/ICE)"만 중계합니다. 실제 화면 영상은 WebRTC로
 *   기기와 기기 사이에 직접(P2P) 흐르며, 같은 Wi-Fi/핫스팟이면 인터넷을 거치지 않습니다.
 *
 * 환경 변수(선택)
 *   PORT=8080                 포트
 *   HOST=0.0.0.0              바인딩 주소
 *   STUN_URLS=stun:a,stun:b   STUN 서버 목록
 *   LOCAL_ONLY=1 (또는 --local) STUN/TURN 을 쓰지 않는 완전 로컬 모드 (같은 네트워크 안에서만 연결)
 *   TURN_URL=turn:host:3478   TURN 서버 (원격 연결이 방화벽에 막힐 때 중계용)
 *   TURN_USERNAME / TURN_CREDENTIAL
 *   HTTPS_KEY / HTTPS_CERT    인증서 경로 (또는 ./certs/key.pem, ./certs/cert.pem 이 있으면 HTTPS)
 *   MAX_RECEIVERS=8           화면 하나를 동시에 볼 수 있는 최대 기기 수
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_RECEIVERS = Number(process.env.MAX_RECEIVERS) || 8;
const ROOM_TTL_MS = 12 * 60 * 60 * 1000; // 방 최대 유지 시간
const CODE_TTL_MS = 10 * 60 * 1000; // 6자리 코드 유효 시간 (화면에 띄워 둔 동안 자동 갱신)
const PEER_GRACE_MS = 20 * 1000; // 이벤트 연결이 끊긴 뒤 재접속을 기다리는 시간
const MAX_BODY = 256 * 1024;
const VERSION = '0.1.0';

// ───────────────────────── ICE / 네트워크 정보 ─────────────────────────

const LOCAL_ONLY = process.argv.includes('--local') || process.env.LOCAL_ONLY === '1';

function iceServers() {
  const list = [];
  if (LOCAL_ONLY) return list;
  const stunEnv = process.env.STUN_URLS ?? 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478';
  const stun = stunEnv.split(',').map((s) => s.trim()).filter(Boolean);
  if (stun.length) list.push({ urls: stun });
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  return list;
}

function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
    }
  }
  const score = ({ name, address }) =>
    (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address) ? 0 : 1) +
    (/docker|veth|vEthernet|VirtualBox|VMware|vbox|^br-|utun|tailscale|zerotier|^zt/i.test(name) ? 2 : 0);
  return out.sort((a, b) => score(a) - score(b));
}

// ───────────────────────── 방 / 참가자 상태 (메모리) ─────────────────────────

/** @type {Map<string, any>} */ const rooms = new Map(); // roomId → room
/** @type {Map<string, string>} */ const codes = new Map(); // 6자리 코드 → roomId
/** @type {Map<string, string>} */ const secrets = new Map(); // QR 비밀값 → roomId
/** @type {Map<string, any>} */ const peers = new Map(); // peerId → peer

const rid = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function newCode() {
  for (let i = 0; i < 100; i++) {
    const c = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    if (!codes.has(c)) return c;
  }
  throw new Error('사용 가능한 코드가 없습니다');
}

function issueCode(room) {
  if (room.code) codes.delete(room.code);
  room.code = newCode();
  room.codeExpires = Date.now() + CODE_TTL_MS;
  codes.set(room.code, room.id);
}

function cleanLabel(s) {
  return String(s || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40) || '이름 없는 기기';
}

function createPeer(room, role, isHost, label, ip) {
  const peer = {
    id: rid(9),
    token: rid(18),
    roomId: room.id,
    role, // 'send' | 'recv'
    isHost,
    label: cleanLabel(label),
    ip,
    res: null,
    queue: [],
    graceTimer: null,
  };
  peers.set(peer.id, peer);
  room.peers.add(peer.id);
  // 이벤트 스트림에 한 번도 붙지 않으면 정리
  peer.graceTimer = setTimeout(() => removePeer(peer, 'never-connected'), PEER_GRACE_MS * 2);
  return peer;
}

const publicPeer = (p) => ({ peerId: p.id, role: p.role, isHost: p.isHost, label: p.label });

function send(peer, msg) {
  if (peer.res) {
    peer.res.write(`data: ${JSON.stringify(msg)}\n\n`);
  } else {
    peer.queue.push(msg);
    if (peer.queue.length > 300) peer.queue.shift();
  }
}

function broadcast(room, msg, exceptId) {
  for (const id of room.peers) {
    if (id === exceptId) continue;
    const p = peers.get(id);
    if (p) send(p, msg);
  }
}

function removePeer(peer, reason) {
  if (!peers.has(peer.id)) return;
  clearTimeout(peer.graceTimer);
  peers.delete(peer.id);
  const room = rooms.get(peer.roomId);
  if (peer.res) {
    try { peer.res.end(); } catch { /* 이미 닫힘 */ }
    peer.res = null;
  }
  if (!room) return;
  room.peers.delete(peer.id);
  if (peer.isHost) {
    closeRoom(room, reason === 'leave' ? 'host-left' : 'host-lost');
  } else {
    broadcast(room, { type: 'peer-left', peerId: peer.id, reason });
  }
}

function closeRoom(room, reason) {
  if (!rooms.has(room.id)) return;
  rooms.delete(room.id);
  codes.delete(room.code);
  secrets.delete(room.secret);
  for (const id of room.peers) {
    const p = peers.get(id);
    if (!p) continue;
    clearTimeout(p.graceTimer);
    if (p.res) {
      p.res.write(`data: ${JSON.stringify({ type: 'room-closed', reason })}\n\n`);
      try { p.res.end(); } catch { /* 무시 */ }
    }
    peers.delete(id);
  }
}

function findRoom({ secret, code }) {
  let roomId;
  if (secret) roomId = secrets.get(String(secret));
  else if (code) {
    roomId = codes.get(String(code).replace(/\D/g, ''));
    const r = roomId && rooms.get(roomId);
    if (r && r.codeExpires < Date.now()) return null;
  }
  return roomId ? rooms.get(roomId) || null : null;
}

function roomCapacity(room) {
  const guests = [...room.peers].map((id) => peers.get(id)).filter((p) => p && !p.isHost);
  const limit = room.hostRole === 'send' ? MAX_RECEIVERS : 1;
  return { guests: guests.length, limit, full: guests.length >= limit };
}

function authPeer(body) {
  const peer = peers.get(String(body.peer || ''));
  if (!peer || !safeEqual(peer.token, body.token || '')) return null;
  return peer;
}

// 오래된 방 정리
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.created > ROOM_TTL_MS) closeRoom(room, 'expired');
  }
}, 60_000).unref();

// ───────────────────────── 간단한 요청 제한 (코드 무차별 대입 방지) ─────────────────────────

const buckets = new Map();
function rateLimited(ip, key, limit, windowMs) {
  const k = `${key}:${ip}`;
  const now = Date.now();
  let b = buckets.get(k);
  if (!b || b.reset < now) {
    b = { count: 0, reset: now + windowMs };
    buckets.set(k, b);
  }
  b.count += 1;
  return b.count > limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 60_000).unref();

function clientIp(req) {
  const sock = req.socket.remoteAddress || '';
  // 같은 PC의 터널/리버스 프록시(cloudflared 등)를 거친 경우에만 전달 헤더를 신뢰
  if (/^(::1|127\.|::ffff:127\.)/.test(sock)) {
    const fwd = req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return sock;
}

// ───────────────────────── HTTP 유틸 ─────────────────────────

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
    "media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
};

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('요청이 너무 큽니다'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text)); // sendBeacon 은 text/plain 으로 오므로 Content-Type 과 무관하게 파싱
      } catch {
        reject(Object.assign(new Error('잘못된 JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, SECURITY_HEADERS);
    return res.end('Forbidden');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ───────────────────────── API ─────────────────────────

let scheme = 'http';

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/config') {
    const hostName = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const isLocalHost = ['localhost', '127.0.0.1', '::1'].includes(hostName);
    return json(res, 200, {
      version: VERSION,
      iceServers: iceServers(),
      maxReceivers: MAX_RECEIVERS,
      // 같은 PC에서 localhost 로 연 경우에만, 휴대폰이 접속할 LAN 주소를 알려줌
      lanUrls: isLocalHost ? lanAddresses().map((a) => ({ name: a.name, url: `${scheme}://${a.address}:${PORT}` })) : [],
    });
  }

  if (route === 'GET /api/events') {
    const peer = authPeer({ peer: url.searchParams.get('peer'), token: url.searchParams.get('token') });
    if (!peer) return json(res, 401, { error: '세션이 만료되었습니다' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...SECURITY_HEADERS,
    });
    res.write('retry: 2000\n\n');
    if (peer.res && peer.res !== res) {
      try { peer.res.end(); } catch { /* 무시 */ }
    }
    peer.res = res;
    clearTimeout(peer.graceTimer);
    const pending = peer.queue.splice(0);
    for (const m of pending) send(peer, m);
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    req.on('close', () => {
      clearInterval(ping);
      if (peer.res === res) {
        peer.res = null;
        clearTimeout(peer.graceTimer);
        peer.graceTimer = setTimeout(() => removePeer(peer, 'timeout'), PEER_GRACE_MS);
      }
    });
    return;
  }

  if (req.method !== 'POST') return json(res, 404, { error: 'not found' });
  const body = await readBody(req);

  if (url.pathname === '/api/rooms') {
    if (rateLimited(ip, 'create', 30, 60_000)) return json(res, 429, { error: '잠시 후 다시 시도해 주세요' });
    const hostRole = body.role === 'recv' ? 'recv' : 'send';
    const room = { id: rid(9), secret: rid(18), code: null, codeExpires: 0, hostRole, created: Date.now(), peers: new Set() };
    issueCode(room);
    rooms.set(room.id, room);
    secrets.set(room.secret, room.id);
    const host = createPeer(room, hostRole, true, body.label, ip);
    room.hostPeerId = host.id;
    return json(res, 200, {
      roomId: room.id,
      secret: room.secret,
      code: room.code,
      codeExpiresAt: room.codeExpires,
      peerId: host.id,
      token: host.token,
      role: hostRole,
      hostRole,
    });
  }

  if (url.pathname === '/api/lookup' || url.pathname === '/api/join') {
    const byCode = !body.secret && body.code;
    if (byCode && rateLimited(ip, 'code', 30, 5 * 60_000)) {
      return json(res, 429, { error: '코드 입력 시도가 너무 많습니다. 몇 분 뒤 다시 시도해 주세요' });
    }
    const room = findRoom(body);
    if (!room) return json(res, 404, { error: byCode ? '코드가 맞지 않거나 만료되었습니다' : '연결이 만료되었습니다. QR을 다시 만들어 주세요' });
    const cap = roomCapacity(room);
    const guestRole = room.hostRole === 'send' ? 'recv' : 'send';
    const host = peers.get(room.hostPeerId);
    if (url.pathname === '/api/lookup') {
      return json(res, 200, { hostRole: room.hostRole, guestRole, hostLabel: host ? host.label : '', ...cap });
    }
    if (cap.full) {
      return json(res, 409, { error: room.hostRole === 'recv' ? '이 모니터는 이미 다른 화면을 받고 있습니다' : `최대 ${cap.limit}대까지 볼 수 있습니다` });
    }
    const guest = createPeer(room, guestRole, false, body.label, ip);
    const others = [...room.peers].filter((id) => id !== guest.id).map((id) => peers.get(id)).filter(Boolean);
    broadcast(room, { type: 'peer-joined', peer: publicPeer(guest) }, guest.id);
    return json(res, 200, {
      roomId: room.id,
      peerId: guest.id,
      token: guest.token,
      role: guestRole,
      hostRole: room.hostRole,
      peers: others.map(publicPeer),
    });
  }

  const peer = authPeer(body);
  if (!peer) return json(res, 401, { error: '세션이 만료되었습니다' });
  const room = rooms.get(peer.roomId);

  if (url.pathname === '/api/signal') {
    const target = peers.get(String(body.to || ''));
    if (!room || !target || target.roomId !== room.id) return json(res, 404, { error: '상대 기기를 찾을 수 없습니다' });
    send(target, { type: 'signal', from: peer.id, data: body.data });
    return json(res, 200, { ok: true });
  }

  if (url.pathname === '/api/code/refresh') {
    if (!room || !peer.isHost) return json(res, 403, { error: '권한이 없습니다' });
    issueCode(room);
    return json(res, 200, { code: room.code, codeExpiresAt: room.codeExpires });
  }

  if (url.pathname === '/api/leave') {
    removePeer(peer, 'leave');
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'not found' });
}

async function onRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://x');
  } catch {
    res.writeHead(400);
    return res.end();
  }
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS);
      return res.end();
    }
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : '서버 오류' });
    if (!err.status) console.error(err);
  }
}

// ───────────────────────── 서버 시작 ─────────────────────────

function loadTls() {
  const key = process.env.HTTPS_KEY || path.join(__dirname, 'certs', 'key.pem');
  const cert = process.env.HTTPS_CERT || path.join(__dirname, 'certs', 'cert.pem');
  if (fs.existsSync(key) && fs.existsSync(cert)) {
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  }
  return null;
}

/** 터미널에 QR 코드 출력 (흰 배경/검은 모듈로 고정해 어두운 터미널에서도 인식되게) */
function terminalQr(text) {
  try {
    const qrcode = require('./public/vendor/qrcode.js');
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const m = 2;
    const dark = (r, c) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
    const lines = [];
    for (let r = -m; r < n + m; r += 2) {
      let line = '\x1b[47m\x1b[30m';
      for (let c = -m; c < n + m; c++) {
        const t = dark(r, c);
        const b = dark(r + 1, c);
        line += t && b ? '█' : t ? '▀' : b ? '▄' : ' ';
      }
      lines.push(line + '\x1b[0m');
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

const tls = loadTls();
scheme = tls ? 'https' : 'http';
const server = tls ? https.createServer(tls, onRequest) : http.createServer(onRequest);
server.keepAliveTimeout = 65_000;
server.requestTimeout = 0; // SSE 연결이 끊기지 않게

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n포트 ${PORT} 이(가) 이미 사용 중입니다. 다른 포트로 실행하려면:  PORT=8090 node server.js\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const lans = lanAddresses();
  console.log('\n  ■ Shareview 서버가 켜졌습니다 (v' + VERSION + ')\n');
  console.log(`  이 PC에서 열기  : ${scheme}://localhost:${PORT}`);
  for (const a of lans) console.log(`  휴대폰에서 열기 : ${scheme}://${a.address}:${PORT}   (${a.name})`);
  if (!lans.length) console.log('  (네트워크 연결이 없습니다. Wi-Fi 또는 핫스팟에 연결해 주세요)');
  if (lans[0] && process.stdout.isTTY) {
    console.log('\n  휴대폰 카메라로 아래 QR을 찍으면 바로 열립니다 (같은 Wi-Fi/핫스팟 필요)\n');
    console.log(terminalQr(`${scheme}://${lans[0].address}:${PORT}`));
  }
  const ice = iceServers();
  console.log(`\n  STUN/TURN: ${ice.length ? ice.map((s) => [].concat(s.urls).join(', ')).join(' | ') : '사용 안 함 (완전 로컬 모드)'}`);
  console.log('  종료하려면 Ctrl + C\n');
});
