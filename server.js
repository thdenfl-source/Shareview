#!/usr/bin/env node
'use strict';
/**
 * Shareview — 오프라인 모드 서버 (정적 파일 + 내장 중계)
 *
 * 평소에는 이 서버가 필요 없습니다. GitHub Pages 주소를 열면 연결 정보가 인터넷의 공개 중계(암호화)로 오갑니다.
 * 이 서버는 인터넷이 아예 없는 곳(PC 핫스팟 등)에서 쓰는 '오프라인 모드'입니다.
 *
 * - 외부 라이브러리 없음: Node.js 18 이상만 있으면 `node server.js` 로 실행됩니다.
 * - /mqtt : 아주 작은 MQTT 중계(WebSocket). 연결 정보(SDP/ICE)만 오가고, 화면 영상은 WebRTC로
 *   기기와 기기 사이에 직접 흐릅니다.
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
 *   ALLOW_ORIGINS=http://a,…  /mqtt 에 붙어도 되는 다른 사이트 주소 (기본: 이 서버 주소만)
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
const VERSION = '0.2.0';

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

// ───────────────────────── 내장 중계 (WebSocket 위 MQTT 3.1.1, QoS 0) ─────────────────────────
//
// 브라우저(relay.js)는 인터넷의 공개 MQTT 중계 대신 이 PC의 /mqtt 로 붙는다.
// 방 하나 = 토픽 하나. 받은 글을 같은 토픽 구독자 모두에게 그대로 넘길 뿐, 글 내용은 보지 않는다.

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PACKET = 256 * 1024; // MQTT 패킷 하나의 최대 크기
const MAX_FRAME = 512 * 1024; // WebSocket 메시지 하나의 최대 크기
const MAX_CLIENTS = 200;
const MAX_SUBS = 8; // 클라이언트 하나가 구독할 수 있는 토픽 수
const IDLE_MS = 150_000; // 이만큼 아무 글도 없으면 끊는다 (브라우저는 30초마다 PING)
const TOPIC_RE = /^shareview\/v1\/[A-Za-z0-9_-]{8,40}$/;
const ALLOW_ORIGINS = (process.env.ALLOW_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);

/** @type {Set<any>} */ const clients = new Set();
/** @type {Map<string, Set<any>>} */ const topics = new Map(); // 토픽 → 구독한 클라이언트들

const mqttStr = (str) => {
  const b = Buffer.from(str, 'utf8');
  return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]);
};
const mqttLen = (n) => {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 128;
    out.push(d);
  } while (n > 0);
  return Buffer.from(out);
};
const mqttPkt = (type, body) => Buffer.concat([Buffer.from([type]), mqttLen(body.length), body]);

function wsSend(c, payload) {
  if (c.closed) return;
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x82, n])
    : n < 65536 ? Buffer.from([0x82, 126, n >> 8, n & 255])
      : Buffer.from([0x82, 127, 0, 0, 0, 0, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
  c.socket.write(Buffer.concat([head, payload]));
}

function wsClose(c, code = 1000) {
  if (c.closed) return;
  try { c.socket.write(Buffer.from([0x88, 2, code >> 8, code & 255])); } catch { /* 이미 끊김 */ }
  c.closed = true;
  c.socket.end();
  setTimeout(() => c.socket.destroy(), 1000).unref();
}

function dropClient(c) {
  clients.delete(c);
  clearTimeout(c.idle);
  for (const t of c.subs) {
    const set = topics.get(t);
    if (!set) continue;
    set.delete(c);
    if (!set.size) topics.delete(t);
  }
  c.subs.clear();
}

function onMqttPacket(c, first, body) {
  const type = first & 0xf0;
  if (!c.connected && type !== 0x10) return wsClose(c, 1002);
  const u16 = (i) => (body[i] << 8) | body[i + 1];
  const readStr = (i) => {
    if (i + 2 > body.length) return null;
    const n = u16(i);
    if (i + 2 + n > body.length) return null;
    return { s: body.subarray(i + 2, i + 2 + n).toString('utf8'), next: i + 2 + n };
  };
  switch (type) {
    case 0x10: // CONNECT
      if (c.connected) return wsClose(c, 1002);
      c.connected = true;
      return wsSend(c, Buffer.from([0x20, 2, 0, 0])); // CONNACK: 받아들임
    case 0x80: { // SUBSCRIBE
      const pid = u16(0);
      const granted = [];
      for (let i = 2; i < body.length;) {
        const t = readStr(i);
        if (!t || t.next >= body.length) return wsClose(c, 1002);
        i = t.next + 1; // 요청한 QoS 바이트는 무시하고 0으로 준다
        if (TOPIC_RE.test(t.s) && (c.subs.has(t.s) || c.subs.size < MAX_SUBS)) {
          c.subs.add(t.s);
          if (!topics.has(t.s)) topics.set(t.s, new Set());
          topics.get(t.s).add(c);
          granted.push(0);
        } else {
          granted.push(0x80); // 거절
        }
      }
      return wsSend(c, mqttPkt(0x90, Buffer.from([pid >> 8, pid & 255, ...granted])));
    }
    case 0xa0: { // UNSUBSCRIBE
      const pid = u16(0);
      for (let i = 2; i < body.length;) {
        const t = readStr(i);
        if (!t) return wsClose(c, 1002);
        i = t.next;
        c.subs.delete(t.s);
        const set = topics.get(t.s);
        if (set) { set.delete(c); if (!set.size) topics.delete(t.s); }
      }
      return wsSend(c, Buffer.from([0xb0, 2, pid >> 8, pid & 255]));
    }
    case 0x30: { // PUBLISH
      const qos = (first >> 1) & 3;
      const t = readStr(0);
      if (!t || qos === 3) return wsClose(c, 1002);
      let i = t.next;
      if (qos > 0) {
        const pid = u16(i);
        i += 2;
        if (qos === 1) wsSend(c, Buffer.from([0x40, 2, pid >> 8, pid & 255])); // PUBACK
        else return wsClose(c, 1002); // QoS 2 는 쓰지 않는다
      }
      if (!TOPIC_RE.test(t.s)) return undefined;
      const set = topics.get(t.s);
      if (!set) return undefined;
      const out = wsSendable(mqttPkt(0x30, Buffer.concat([mqttStr(t.s), body.subarray(i)])));
      for (const sub of set) out(sub); // 보낸 기기에도 돌려준다(공개 중계와 같게) — relay.js 가 자기 글은 거른다
      return undefined;
    }
    case 0xc0: // PINGREQ
      return wsSend(c, Buffer.from([0xd0, 0]));
    case 0xe0: // DISCONNECT
      return wsClose(c);
    default:
      return undefined; // PUBACK 등 — 무시
  }
}

const wsSendable = (payload) => (c) => wsSend(c, payload);

/** WebSocket 메시지(이진) → MQTT 패킷들. 한 패킷이 여러 메시지에 걸쳐 올 수도 있다 */
function onWsBinary(c, data) {
  c.mbuf = c.mbuf.length ? Buffer.concat([c.mbuf, data]) : data;
  let i = 0;
  const b = c.mbuf;
  while (i + 2 <= b.length && !c.closed) {
    let n = 0;
    let mul = 1;
    let j = i + 1;
    let d;
    do {
      if (j >= b.length || j - i > 4) { if (j - i > 4) wsClose(c, 1002); c.mbuf = b.subarray(i); return; }
      d = b[j++];
      n += (d & 127) * mul;
      mul *= 128;
    } while (d & 128);
    if (n > MAX_PACKET) return wsClose(c, 1009);
    if (j + n > b.length) break;
    onMqttPacket(c, b[i], b.subarray(j, j + n));
    i = j + n;
  }
  c.mbuf = b.subarray(i);
  if (c.mbuf.length > MAX_PACKET + 8) wsClose(c, 1009);
}

/** WebSocket 바이트 → 프레임들 */
function onWsData(c, chunk) {
  c.buf = c.buf.length ? Buffer.concat([c.buf, chunk]) : chunk;
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = b[0] & 0x80;
    const op = b[0] & 0x0f;
    const masked = b[1] & 0x80;
    let len = b[1] & 0x7f;
    let i = 2;
    if (len === 126) {
      if (b.length < 4) return;
      len = b.readUInt16BE(2);
      i = 4;
    } else if (len === 127) {
      if (b.length < 10) return;
      if (b.readUInt32BE(2) !== 0) return wsClose(c, 1009);
      len = b.readUInt32BE(6);
      i = 10;
    }
    if (!masked) return wsClose(c, 1002); // 브라우저가 보내는 프레임은 반드시 가려져(masked) 있다
    if (len > MAX_FRAME) return wsClose(c, 1009);
    if (b.length < i + 4 + len) return;
    const mask = b.subarray(i, i + 4);
    const payload = Buffer.from(b.subarray(i + 4, i + 4 + len));
    for (let k = 0; k < payload.length; k++) payload[k] ^= mask[k & 3];
    c.buf = b.subarray(i + 4 + len);
    clearTimeout(c.idle);
    c.idle = setTimeout(() => wsClose(c, 1001), IDLE_MS);

    if (op === 0x8) return wsClose(c); // 닫기
    if (op === 0x9) { // ping → pong
      if (!c.closed) c.socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload.subarray(0, 125)]));
      continue;
    }
    if (op === 0xa) continue; // pong
    if (op === 0x2 || (op === 0x0 && c.frag)) {
      c.frag = c.frag ? Buffer.concat([c.frag, payload]) : payload;
      if (c.frag.length > MAX_FRAME) return wsClose(c, 1009);
      if (fin) {
        const msg = c.frag;
        c.frag = null;
        onWsBinary(c, msg);
        if (c.closed) return;
      }
      continue;
    }
    return wsClose(c, 1003); // 글(text) 프레임 등은 받지 않는다
  }
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 브라우저가 아닌 도구
  if (ALLOW_ORIGINS.includes(origin)) return true;
  try {
    return new URL(origin).host === String(req.headers.host || '');
  } catch {
    return false;
  }
}

function onUpgrade(req, socket) {
  const reject = (code, text) => {
    socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  let pathname;
  try { pathname = new URL(req.url, 'http://x').pathname; } catch { return reject(400, 'Bad Request'); }
  const key = req.headers['sec-websocket-key'];
  if (pathname !== '/mqtt' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key) return reject(404, 'Not Found');
  if (!originAllowed(req)) return reject(403, 'Forbidden');
  if (clients.size >= MAX_CLIENTS) return reject(503, 'Service Unavailable');
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim());
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n${protos.includes('mqtt') ? 'Sec-WebSocket-Protocol: mqtt\r\n' : ''}\r\n`);
  socket.setNoDelay(true);
  socket.setTimeout(0);
  const c = { socket, buf: Buffer.alloc(0), mbuf: Buffer.alloc(0), frag: null, subs: new Set(), connected: false, closed: false, idle: 0 };
  c.idle = setTimeout(() => wsClose(c, 1001), IDLE_MS);
  clients.add(c);
  socket.on('data', (chunk) => {
    try { onWsData(c, chunk); } catch (err) { console.error(err); wsClose(c, 1011); }
  });
  socket.on('close', () => { c.closed = true; dropClient(c); });
  socket.on('error', () => { c.closed = true; dropClient(c); });
}

// ───────────────────────── HTTP 유틸 ─────────────────────────

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

/** connect-src 에 이 서버의 ws:// 주소를 적어 둔다 ('self' 만으로는 ws 를 허용하지 않는 브라우저가 있다) */
function headersFor(req) {
  const host = String(req.headers.host || '');
  const ws = /^[A-Za-z0-9.:[\]-]{1,100}$/.test(host) ? ` ws://${host} wss://${host}` : '';
  return {
    ...SECURITY_HEADERS,
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
      `media-src 'self' blob:; connect-src 'self'${ws}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
  };
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(obj));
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
      ...headersFor(req),
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ───────────────────────── API ─────────────────────────

let scheme = 'http';

function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/config') {
    const hostName = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const isLocalHost = ['localhost', '127.0.0.1', '::1'].includes(hostName);
    return json(res, 200, {
      local: true, // 이 서버로 연 페이지는 오프라인 모드 — 연결 정보를 /mqtt 로 주고받는다
      version: VERSION,
      iceServers: iceServers(),
      maxReceivers: MAX_RECEIVERS,
      // 같은 PC에서 localhost 로 연 경우에만, 휴대폰이 접속할 LAN 주소를 알려줌
      lanUrls: isLocalHost ? lanAddresses().map((a) => ({ name: a.name, url: `${scheme}://${a.address}:${PORT}` })) : [],
    });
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
    if (url.pathname.startsWith('/api/')) return handleApi(req, res, url);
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
server.on('upgrade', onUpgrade);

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
  console.log('\n  ■ Shareview 오프라인 모드가 켜졌습니다 (v' + VERSION + ')\n');
  console.log('  (인터넷이 있으면 이 서버 없이 GitHub Pages 주소로 써도 됩니다)\n');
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
