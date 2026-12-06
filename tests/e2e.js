#!/usr/bin/env node
/* Shareview 두 기기 연결 자동 테스트
 *
 * 헤드리스 Chromium 으로 "PC"와 "휴대폰"을 따로 띄워 실제 WebRTC 연결까지 확인합니다.
 * 화면 캡처(getDisplayMedia)는 움직이는 캔버스로 대신합니다.
 *
 *   node tests/e2e.js                 # 오프라인 모드(server.js 내장 중계)
 *   node tests/e2e.js --local         # 오프라인 + 완전 로컬 모드(STUN/TURN 없음)
 *   node tests/e2e.js --static        # 정적 사이트 모드(GitHub Pages 처럼 — 서버 없이 암호화 중계)
 *   node tests/e2e.js --shots <폴더>  # 화면 캡처 저장
 *
 * --static 에서는 public/ 을 따로 띄운 정적 서버로 열고, 인터넷의 공개 중계 대신
 * server.js 의 /mqtt 를 '공개 중계' 둘(localhost · 127.0.0.1)로 써서 두 길로 같은 글이 와도 한 번만 처리하는지 본다.
 *
 * 필요: playwright (npm install --no-save playwright && npx playwright install chromium)
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const { chromium, devices } = require('playwright');

const LOCAL = process.argv.includes('--local');
const STATIC = process.argv.includes('--static');
const shotsIdx = process.argv.indexOf('--shots');
const SHOTS = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;
const PORT = Number(process.env.TEST_PORT) || 18000 + Math.floor(Math.random() * 1000);
const STATIC_PORT = PORT + 1000;
const PC = STATIC ? `http://localhost:${STATIC_PORT}/` : `http://localhost:${PORT}/`;
const BROKERS = [`ws://localhost:${PORT}/mqtt`, `ws://127.0.0.1:${PORT}/mqtt`];
const LINK_RE = /#r=[A-Za-z0-9_-]{12,32}&k=[A-Za-z0-9_-]{22}&h=[sr]$/;

/** GitHub Pages 대신: public/ 만 그대로 내주는 정적 서버(/api/config 없음) */
function staticServer() {
  const root = path.join(__dirname, '..', 'public');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
  const srv = http.createServer((req, res) => {
    let rel = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': `${types[path.extname(file)] || 'application/octet-stream'}; charset=utf-8` });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((ok) => srv.listen(STATIC_PORT, () => ok(srv)));
}

function fakeScreen() {
  navigator.mediaDevices.getDisplayMedia = async (opts) => {
    window.__gdm = opts; // 고르기 창에 무엇을 요청했나
    const c = document.createElement('canvas');
    c.width = 1280;
    c.height = 720;
    const ctx = c.getContext('2d');
    let t = 0;
    const draw = () => {
      t += 1;
      ctx.fillStyle = '#1e3a5f';
      ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 64px sans-serif';
      ctx.fillText('PC 화면 (테스트)', 60, 120);
      ctx.font = '36px monospace';
      ctx.fillText(`frame ${t}`, 60, 200);
      ctx.fillStyle = '#3fa9f5';
      ctx.fillRect(60 + ((t * 6) % 1100), 300, 120, 120);
      requestAnimationFrame(draw);
    };
    draw();
    const stream = c.captureStream(30);
    const vt = stream.getVideoTracks()[0];
    const settings = vt.getSettings.bind(vt);
    vt.getSettings = () => ({ ...settings(), displaySurface: 'monitor' }); // '전체 화면'을 고른 것처럼
    return stream;
  };
}

/** 모든 기기: WebRTC 연결과 중계 소켓을 기록해 둔다 — 백그라운드에서 OS 가 끊는 상황을 흉내 내려고 */
function trackConnections() {
  const PC = window.RTCPeerConnection;
  window.__pcs = [];
  window.RTCPeerConnection = function RTCPeerConnection(...a) {
    const pc = new PC(...a);
    window.__pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = PC.prototype;
  const WS = window.WebSocket;
  window.__ws = [];
  window.WebSocket = function WebSocket(...a) {
    const ws = new WS(...a);
    window.__ws.push(ws);
    return ws;
  };
  window.WebSocket.prototype = WS.prototype;
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
}

/** 아이폰 저전력 모드 흉내: 사용자가 탭하기 전에는 영상 재생(소리 없는 영상도)이 막힌다 */
function lowPowerMode() {
  // 검사 도구의 evaluate 도 '사용자 동작'으로 쳐지므로 navigator.userActivation 대신 실제 탭(신뢰된 click)만 센다
  let tapAt = 0;
  window.addEventListener('click', (e) => { if (e.isTrusted) tapAt = Date.now(); }, true);
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function playInLowPowerMode() {
    if (Date.now() - tapAt > 1000) return Promise.reject(new DOMException('저전력 모드(검사)', 'NotAllowedError'));
    return play.call(this);
  };
  // autoplay 속성으로 저절로 재생되는 것도 막는다
  new MutationObserver(() => {
    for (const v of document.querySelectorAll('video[autoplay]')) v.removeAttribute('autoplay');
  }).observe(document, { childList: true, subtree: true });
}

/** 홈 화면으로 감: 탭이 숨고, 그 사이 OS 가 연결(WebRTC · 중계 소켓)을 끊어 버린 상황 */
const goBackground = (page) => page.evaluate(() => {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
  for (const pc of window.__pcs) pc.close();
  for (const ws of window.__ws) ws.close();
});

/** 아이폰 Safari 가 뒤에 둔 페이지를 메모리에서 내렸다가 돌아올 때 다시 불러옴 — '떠남' 글도 못 보내고 사라졌다가 새로 열린다 */
const discardAndReload = async (page) => {
  await page.evaluate(() => {
    WebSocket.prototype.send = () => {};
    BroadcastChannel.prototype.postMessage = () => {};
  });
  await page.reload();
};

/** 다시 돌아옴 */
const comeBack = (page) => page.evaluate(() => {
  delete document.visibilityState;
  delete document.hidden;
  document.dispatchEvent(new Event('visibilitychange'));
});

/** 받는 화면의 프레임이 실제로 늘어나는가 */
async function framesFlowing(page) {
  const count = () => page.evaluate(() => document.querySelector('#remote').getVideoPlaybackQuality().totalVideoFrames);
  for (let i = 0; i < 10; i++) {
    const a = await count();
    await page.waitForTimeout(800);
    if ((await count()) > a) return true;
  }
  return false;
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/api/config`);
      if (r.ok) return r.json();
    } catch { /* 아직 안 켜짐 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('서버가 켜지지 않았습니다');
}

const step = (msg) => console.log(`  ✔ ${msg}`);

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ...(LOCAL ? ['--local'] : [])], {
    env: { ...process.env, PORT: String(PORT), ALLOW_ORIGINS: STATIC ? `http://localhost:${STATIC_PORT}` : '' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const site = STATIC ? await staticServer() : null;
  let browser;
  const problems = [];
  try {
    const config = await waitForServer();
    assert.equal(config.local, true, 'server.js 는 오프라인 모드라고 알려야 함');
    if (LOCAL) assert.equal(config.iceServers.length, 0, '로컬 모드에서는 STUN/TURN 이 없어야 함');
    // 휴대폰이 여는 주소: 오프라인 모드는 PC의 LAN 주소, 정적 모드는 사이트 주소 그대로
    // (정적 모드는 암호화(crypto.subtle)가 필요해 안전한 주소여야 한다 — 실제로는 https 인 GitHub Pages)
    const LAN = STATIC ? PC : `${config.lanUrls[0] ? config.lanUrls[0].url : `http://127.0.0.1:${PORT}`}/`;
    const mode = STATIC ? '정적 사이트 모드' : LOCAL ? '오프라인 + 완전 로컬 모드' : '오프라인 모드';
    console.log(`\nShareview e2e  (${mode}, PC=${PC}, 휴대폰=${LAN})`);

    // 검사는 이 PC 안에서만 오간다 — 환경의 프록시(https_proxy 등)가 ws:// 연결을 가로채지 않게 브라우저에는 넘기지 않는다
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k)));
    browser = await chromium.launch({ env });
    const watch = (page, name) => {
      page.on('pageerror', (e) => problems.push(`[${name}] ${e.message}`));
      page.on('console', (m) => {
        // 정적 사이트에는 /api/config 가 없어 404 가 나는 것이 정상
        if (m.type() === 'error' && !/status of 404/.test(m.text())) problems.push(`[${name}] ${m.text()}`);
      });
    };
    /** 새 기기(브라우저 창). 정적 모드면 공개 중계 대신 검사용 중계를 쓰게 한다 */
    const device = async (opts, name, { screen = false, lowPower = false } = {}) => {
      const ctx = await browser.newContext(opts);
      if (STATIC) {
        await ctx.addInitScript((b) => { window.SHAREVIEW_BROKERS = b; }, BROKERS);
        // 돌아오지 않는 손님 정리(실제 90초)를 검사에서는 줄인다
        await ctx.addInitScript(() => { window.SHAREVIEW_TIMING = { giveUpHost: 25000 }; });
      }
      await ctx.addInitScript(trackConnections);
      if (screen) await ctx.addInitScript(fakeScreen);
      if (lowPower) await ctx.addInitScript(lowPowerMode);
      const page = await ctx.newPage();
      watch(page, name);
      return { ctx, page };
    };
    const okChip = STATIC ? '중계 연결됨 2/2' : '오프라인 모드 · 연결됨';
    const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
    const videoReady = () => {
      const v = document.querySelector('#remote');
      return v && v.videoWidth > 0 && !v.paused;
    };

    // ── 1. PC가 화면을 보내고 QR 생성 → 휴대폰이 QR 주소로 접속 ──
    const { ctx: pcCtx, page: pc } = await device({ viewport: { width: 1280, height: 860 } }, 'PC', { screen: true });
    await pcCtx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(PC).origin });
    await pc.goto(PC);
    await pc.waitForSelector('#net-chip[data-state="ok"]');
    assert.equal(await pc.textContent('#net-chip'), STATIC ? '준비됨' : '오프라인 모드');
    await shot(pc, '01-pc-home');
    await pc.click('#btn-share');
    await pc.waitForSelector('#view-send:not([hidden])');
    const joinUrl = (await pc.getAttribute('#send-qr', 'aria-label')).replace('QR 코드: ', '');
    assert.match(joinUrl, LINK_RE);
    assert.ok(joinUrl.endsWith('&h=s'), 'QR에 호스트 역할(보내기)이 들어가야 함');
    assert.ok(joinUrl.startsWith(LAN), STATIC ? 'QR에는 사이트 주소가 들어가야 함' : 'localhost 로 연 PC의 QR에는 LAN 주소가 들어가야 함');
    assert.equal(await pc.evaluate(() => window.__gdm.video.displaySurface), 'monitor', '고르기 창은 "전체 화면" 쪽으로 열려야 함');
    assert.match(await pc.textContent('#send-tip'), /전체 화면을 보내는 중이에요.*바탕화면/);
    await pc.waitForFunction((t) => document.querySelector('#net-chip').textContent === t, okChip);

    const decoded = await pc.evaluate(async () => {
      await new Promise((ok, fail) => {
        const s = document.createElement('script');
        s.src = 'vendor/jsQR.js';
        s.onload = ok;
        s.onerror = fail;
        document.head.append(s);
      });
      const c = document.querySelector('#send-qr');
      const img = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      const r = window.jsQR(img.data, img.width, img.height);
      return r && r.data;
    });
    assert.equal(decoded, joinUrl, 'QR 해독 결과가 접속 주소와 같아야 함');
    await pc.click('#send-qr-card .js-copy-link');
    assert.equal(await pc.evaluate(() => navigator.clipboard.readText()), joinUrl, '링크 복사 = QR 주소');
    step(`PC: 화면 보내기 시작, QR 생성·해독, 링크 복사 (${okChip})`);

    const { page: phone } = await device({ ...devices['Pixel 7'] }, '휴대폰');
    await phone.goto(joinUrl);
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    await phone.waitForFunction(() => document.querySelector('#hud-route').textContent !== '확인 중', null, { timeout: 10000 });
    const route1 = await phone.textContent('#hud-route');
    assert.equal(route1, '로컬 직접');
    step(`휴대폰: QR 주소로 접속해 화면 수신 (${route1})`);
    await phone.waitForTimeout(1500);
    await shot(pc, '02-pc-sending');
    // 조작 버튼은 탭할 때마다 보였다/숨었다 하므로, 숨긴 상태에서 탭해 항상 보이게 시작
    await phone.evaluate(() => { document.querySelector('#hud').hidden = true; });
    await phone.click('#stage', { position: { x: 200, y: 400 } });
    await phone.click('#btn-info');
    assert.equal(await phone.isVisible('#hud-info'), true, '연결 정보 패널이 보여야 함');
    await phone.waitForTimeout(1200);
    await shot(phone, '03-phone-receiving');
    const pipOk = await phone.evaluate(() => !!document.pictureInPictureEnabled);
    assert.equal(await phone.isHidden('#btn-pip'), !pipOk, '작은 창 버튼은 지원하는 브라우저에서만 보여야 함');

    // 휴대폰이 홈 화면에 갔다 옴 — 그 사이 연결이 모두 끊겨도 QR 없이 저절로 다시 이어져야 한다
    const pcs1 = await phone.evaluate(() => window.__pcs.length);
    const tb1 = Date.now();
    await goBackground(phone);
    await phone.waitForSelector('#reconnecting:not([hidden])', { timeout: 10000 });
    await shot(phone, '07-phone-reconnecting');
    await comeBack(phone);
    await phone.waitForFunction((n) => window.__pcs.length > n, pcs1, { timeout: 40000 }); // 새 WebRTC 연결
    await phone.waitForSelector('#reconnecting', { state: 'hidden', timeout: 40000 });
    assert.ok(await framesFlowing(phone), '다시 이어진 뒤 화면이 움직여야 함');
    assert.equal(await phone.evaluate(() => document.body.dataset.view), 'recv');
    await pc.waitForFunction(() => document.querySelector('#viewers .state').textContent === '연결됨');
    assert.equal(await pc.textContent('#viewer-count'), '1');
    step(`휴대폰이 백그라운드에 갔다 오며 연결이 끊겨도 저절로 다시 이어짐 (${((Date.now() - tb1) / 1000).toFixed(1)}초)`);

    // 아이폰 Safari 는 뒤에 둔 페이지를 메모리에서 내렸다가 다시 불러온다 — 그래도 QR 없이 같은 자리로 돌아와야 한다
    const tr1 = Date.now();
    await discardAndReload(phone);
    await phone.waitForFunction(videoReady, null, { timeout: 30000 });
    assert.ok(await framesFlowing(phone), '다시 불러온 뒤 화면이 움직여야 함');
    await pc.waitForFunction(() => document.querySelector('#viewers .state').textContent === '연결됨', null, { timeout: 20000 });
    assert.equal(await pc.textContent('#viewer-count'), '1', '같은 자리로 돌아와야 함(보는 기기 수가 늘면 안 됨)');
    step(`휴대폰 페이지를 브라우저가 다시 불러와도 QR 없이 같은 자리로 이어짐 (${((Date.now() - tr1) / 1000).toFixed(1)}초)`);

    // 아이폰 저전력 모드: 소리 없는 영상도 자동 재생이 막힌다 — '탭해서 화면 보기'로 연다
    const { ctx: iphoneCtx, page: iphone } = await device({ ...devices['iPhone 13'] }, '아이폰', { lowPower: true });
    await iphone.goto(joinUrl);
    await iphone.waitForSelector('#tap-play:not([hidden])', { timeout: 20000 });
    assert.equal(await iphone.evaluate(() => document.querySelector('#remote').paused), true, '탭하기 전에는 멈춰 있어야 함');
    await shot(iphone, '08-iphone-tap-play');
    await iphone.click('#tap-play');
    await iphone.waitForFunction(videoReady, null, { timeout: 10000 });
    await iphone.waitForSelector('#tap-play', { state: 'hidden', timeout: 5000 }); // 재생되면 안내가 사라진다
    assert.ok(await framesFlowing(iphone), '탭한 뒤 화면이 움직여야 함');
    await iphone.goto('about:blank');
    await iphoneCtx.close();
    await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '1', null, { timeout: 30000 });
    step('아이폰 저전력 모드: 자동 재생이 막히면 "탭해서 화면 보기"로 재생');

    // 두 번째 기기: 받은 링크를 붙여 넣어 접속
    const { ctx: tabCtx, page: tab0 } = await device({ ...devices['iPad Mini'] }, '태블릿');
    let tab = tab0;
    await tab.goto(LAN);
    await tab.waitForSelector('#net-chip[data-state="ok"]');
    await tab.fill('#join-link', joinUrl);
    await tab.click('#join-form button[type=submit]');
    await tab.waitForFunction(videoReady, null, { timeout: 20000 });
    await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '2');
    step('태블릿: 링크 붙여 넣기로 접속, 동시 시청 2대');

    // 태블릿이 창을 닫으면(다른 페이지로) PC 목록에서 빠진다 — '떠남' 글 또는 연결 감시
    const t0 = Date.now();
    await tab.goto('about:blank');
    await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '1', null, { timeout: 30000 });
    step(`태블릿이 창을 닫으면 보는 기기 1대로 (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
    await tab.goto(joinUrl);
    await tab.waitForFunction(videoReady, null, { timeout: 20000 });
    await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '2');
    step('같은 QR 주소로 다시 들어오기');

    if (STATIC) {
      // '떠남' 글을 못 보내고 사라진 경우(배터리 · 앱 강제 종료) — 직접 연결 감시로 정리되어야 한다 (30초 남짓 걸려 이 모드에서만)
      const t1 = Date.now();
      await tab.evaluate(() => {
        WebSocket.prototype.send = () => {};
        BroadcastChannel.prototype.postMessage = () => {};
      });
      await tab.close();
      await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '1', null, { timeout: 60000 });
      step(`태블릿이 인사 없이 사라져도 연결 감시로 목록에서 빠짐 (${((Date.now() - t1) / 1000).toFixed(1)}초)`);
      tab = await tabCtx.newPage();
      watch(tab, '태블릿');
      await tab.goto(joinUrl);
      await tab.waitForFunction(videoReady, null, { timeout: 20000 });
      await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '2');
    }

    // 보내는 쪽에서 브라우저의 '공유 중지'를 누른 상황 → 받는 기기들에 일시 중지 안내
    await pc.evaluate(() => document.querySelector('#preview').srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended')));
    await pc.waitForSelector('#send-ended:not([hidden])');
    await phone.waitForSelector('#paused:not([hidden])', { timeout: 10000 });
    await tab.waitForSelector('#paused:not([hidden])', { timeout: 10000 });
    await shot(phone, '04-phone-paused');
    await pc.click('#btn-repick');
    await phone.waitForSelector('#paused', { state: 'hidden', timeout: 10000 });
    await tab.waitForSelector('#paused', { state: 'hidden', timeout: 10000 });
    await pc.waitForSelector('#send-ended', { state: 'hidden' });
    const fa = await phone.evaluate(() => document.querySelector('#remote').getVideoPlaybackQuality().totalVideoFrames);
    await pc.waitForTimeout(1500);
    const fb = await phone.evaluate(() => document.querySelector('#remote').getVideoPlaybackQuality().totalVideoFrames);
    assert.ok(fb > fa, `다시 시작한 뒤 프레임이 들어와야 함 (${fa} → ${fb})`);
    step('보내는 쪽이 공유를 멈추면 받는 기기에 일시 중지 안내, 다시 고르면 자동으로 이어짐');

    await pc.click('#btn-send-stop');
    await phone.waitForSelector('#view-home:not([hidden])', { timeout: 10000 });
    await tab.waitForSelector('#view-home:not([hidden])', { timeout: 10000 });
    step('PC가 공유를 끝내면 받는 기기들은 처음 화면으로');
    await tabCtx.close();

    // ── 2. 휴대폰이 모니터가 되어 QR 생성 → PC가 링크로 접속해 화면 전송 ──
    await phone.goto(LAN);
    await phone.waitForSelector('#net-chip[data-state="ok"]');
    await phone.click('#btn-monitor');
    await phone.waitForSelector('#wait-host:not([hidden])');
    const url2 = (await phone.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', '');
    assert.match(url2, LINK_RE);
    assert.ok(url2.endsWith('&h=r'), 'QR에 호스트 역할(받기)이 들어가야 함');
    await phone.waitForFunction((t) => document.querySelector('#net-chip').textContent === t, okChip);
    await shot(phone, '05-phone-monitor-qr');
    step('휴대폰: 모니터 모드, QR 표시');

    const sendToMonitor = async (page, url = url2) => {
      await page.goto(PC);
      await page.waitForSelector('#net-chip[data-state="ok"]');
      await page.fill('#join-link', url);
      await page.click('#join-form button[type=submit]');
      await page.waitForSelector('#view-pick:not([hidden])');
      assert.match(await page.textContent('#pick-title'), /모니터가 기다리고 있어요$/);
      assert.equal(await page.isVisible('#pick-app'), false, 'PC에는 아이폰 앱 버튼이 없어야 함');
      await page.click('#btn-pick');
    };
    await sendToMonitor(pc);
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    await pc.waitForSelector('#view-send:not([hidden])');
    step('PC: 링크 붙여 넣기 → 화면 선택 → 휴대폰 모니터에 표시');

    // 모니터는 한 대만 받는다 — 다른 PC가 같은 QR로 들어오면 안내
    const { ctx: pc2Ctx, page: pc2 } = await device({ viewport: { width: 1100, height: 760 } }, 'PC 2', { screen: true });
    await sendToMonitor(pc2);
    await pc2.waitForFunction(() => /이미 다른 화면을 받고/.test(document.querySelector('#toast').textContent), null, { timeout: 15000 });
    await pc2Ctx.close();
    step('두 번째 PC는 "이미 다른 화면을 받고 있어요" 안내');

    await pc.click('#btn-change');
    await pc.waitForTimeout(1500);
    const frames = () => phone.evaluate(() => document.querySelector('#remote').getVideoPlaybackQuality().totalVideoFrames);
    const f1 = await frames();
    await pc.waitForTimeout(1500);
    const f2 = await frames();
    assert.ok(f2 > f1, `화면을 바꾼 뒤에도 프레임이 들어와야 함 (${f1} → ${f2})`);
    await shot(phone, '06-phone-as-monitor');
    step('연결을 유지한 채 보낼 화면 바꾸기');

    // 모니터(휴대폰)가 홈 화면에 갔다 옴 — 돌아오면 보내던 PC에 알려 곧바로 다시 잇는다
    const tb2 = Date.now();
    const sendTitle = await pc.textContent('#send-title');
    const pcs2 = await phone.evaluate(() => window.__pcs.length);
    await goBackground(phone);
    await phone.waitForSelector('#reconnecting:not([hidden])', { timeout: 10000 });
    await comeBack(phone);
    await phone.waitForFunction((n) => window.__pcs.length > n, pcs2, { timeout: 40000 }); // 새 WebRTC 연결
    await phone.waitForSelector('#reconnecting', { state: 'hidden', timeout: 40000 });
    assert.ok(await framesFlowing(phone), '다시 이어진 뒤 모니터 화면이 움직여야 함');
    await pc.waitForFunction((t) => document.querySelector('#send-title').textContent === t, sendTitle);
    step(`모니터가 백그라운드에 갔다 와도 보내던 PC와 저절로 다시 이어짐 (${((Date.now() - tb2) / 1000).toFixed(1)}초)`);

    // 모니터(아이폰 Safari)의 페이지가 메모리에서 내려졌다가 다시 불러와짐 — 같은 QR 방을 다시 열고 PC가 곧바로 다시 잇는다
    const tr2 = Date.now();
    await discardAndReload(phone);
    await phone.waitForFunction(videoReady, null, { timeout: 30000 });
    assert.ok(await framesFlowing(phone), '다시 불러온 모니터 화면이 움직여야 함');
    assert.equal((await phone.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', ''), url2, '다시 연 모니터도 같은 QR이어야 함');
    await pc.waitForFunction((t) => document.querySelector('#send-title').textContent === t, sendTitle, { timeout: 20000 });
    step(`모니터 페이지를 브라우저가 다시 불러와도 같은 QR로 열리고 PC가 저절로 다시 이음 (${((Date.now() - tr2) / 1000).toFixed(1)}초)`);

    // 보내는 PC 쪽 연결이 끊김(Wi-Fi 끊김 등) — PC 화면에 '다시 연결하는 중'이 보였다가 저절로 이어진다
    const tb3 = Date.now();
    await goBackground(pc);
    await pc.waitForFunction(() => document.querySelector('#send-title').textContent === '모니터와 다시 연결하는 중…', null, { timeout: 10000 });
    await comeBack(pc);
    await pc.waitForFunction((t) => document.querySelector('#send-title').textContent === t, sendTitle, { timeout: 40000 });
    await phone.waitForSelector('#reconnecting', { state: 'hidden', timeout: 20000 });
    assert.ok(await framesFlowing(phone), '보내는 PC가 다시 이은 뒤 모니터 화면이 움직여야 함');
    step(`보내는 PC의 연결이 끊겨도 저절로 다시 이음 (${((Date.now() - tb3) / 1000).toFixed(1)}초)`);

    await pc.click('#btn-send-stop');
    await phone.waitForSelector('#wait-host:not([hidden])', { timeout: 10000 });
    step('보내던 PC가 나가면 모니터는 다시 QR 대기');

    await sendToMonitor(pc);
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    step('같은 QR로 다시 보내기');
    await phone.evaluate(() => document.querySelector('#hud .js-leave').click()); // 조작 막대의 ✕
    await pc.waitForSelector('#view-home:not([hidden])', { timeout: 10000 });
    step('모니터가 끝내면 보내던 PC는 처음 화면으로');

    if (STATIC) {
      // 보내던 PC가 인사 없이 사라짐(배터리 · 강제 종료) → 다른 PC가 같은 QR로 모니터를 이어받을 수 있어야 한다
      await phone.click('#btn-monitor');
      await phone.waitForSelector('#wait-host:not([hidden])');
      const url3 = (await phone.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', '');
      const pcA = await pcCtx.newPage();
      watch(pcA, 'PC A');
      await sendToMonitor(pcA, url3);
      await phone.waitForFunction(videoReady, null, { timeout: 20000 });
      await pcA.evaluate(() => {
        WebSocket.prototype.send = () => {};
        BroadcastChannel.prototype.postMessage = () => {};
      });
      await pcA.close();
      await phone.waitForSelector('#reconnecting:not([hidden])', { timeout: 30000 });
      assert.equal(await phone.isVisible('#btn-reconnect-qr'), true, '모니터에는 QR 다시 띄우기 버튼');
      await phone.waitForTimeout(6000); // 5초 넘게 끊긴 자리는 새 기기에 내준다
      const pcs3 = await phone.evaluate(() => window.__pcs.length);
      const pcB = await pcCtx.newPage();
      watch(pcB, 'PC B');
      await sendToMonitor(pcB, url3);
      await phone.waitForFunction((n) => window.__pcs.length > n, pcs3, { timeout: 20000 });
      await phone.waitForSelector('#reconnecting', { state: 'hidden', timeout: 20000 });
      await phone.waitForFunction(videoReady, null, { timeout: 20000 });
      assert.ok(await framesFlowing(phone), '이어받은 PC의 화면이 보여야 함');
      step('보내던 PC가 인사 없이 사라지면 다른 PC가 같은 QR로 모니터를 이어받음');
      await pcB.click('#btn-send-stop');
      await phone.waitForSelector('#wait-host:not([hidden])', { timeout: 10000 });
      await pcB.close();
    }

    // 아이폰이 보내는 쪽: 브라우저로는 Shareview 화면이 떠 있는 동안만 보낼 수 있다(다른 앱으로 가면 캡처가 끝난다)
    // — 안내가 정확해야 하고, 받는 쪽에도 무엇을 하면 되는지 보이고, '다시 보내기' 한 번으로 이어져야 한다
    if (!(await phone.isVisible('#wait-host'))) {
      await phone.click('#btn-monitor');
      await phone.waitForSelector('#wait-host:not([hidden])');
    }
    const url4 = (await phone.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', '');
    const { ctx: ipCtx, page: ip } = await device({ ...devices['iPhone 13'] }, '아이폰(보내기)', { screen: true });
    await ip.goto(PC);
    await ip.waitForSelector('#net-chip[data-state="ok"]');
    assert.match(await ip.textContent('#share-note'), /Shareview 화면이 떠 있는 동안만/, '아이폰 처음 화면에 보내기 한계 안내');
    await ip.fill('#join-link', url4);
    await ip.click('#join-form button[type=submit]');
    await ip.waitForSelector('#view-pick:not([hidden])');
    // 아이폰에는 'Shareview 앱으로 보내기'(shareview://open#…)도 보인다 — 앱이면 다른 앱으로 가도 끊기지 않는다
    assert.equal(await ip.isVisible('#btn-open-app'), true, '아이폰 고르기 화면에 앱으로 보내기 버튼');
    const appHref = await ip.getAttribute('#btn-open-app', 'href');
    assert.equal(appHref, `shareview://open#${url4.split('#')[1]}`, '앱 주소에 같은 방 정보가 들어가야 함');
    await ip.click('#btn-pick');
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    assert.match(await ip.textContent('#send-tip'), /Shareview 화면이 떠 있는 동안만/, '아이폰에는 "다른 앱으로 가도 계속 보내져요"라고 하면 안 됨');
    assert.equal(await ip.isVisible('#ios-full-guide'), true, '아이폰 전체 화면 보내기 안내');
    await ip.evaluate(() => document.querySelector('#preview').srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended'))); // 다른 앱으로 감
    await phone.waitForSelector('#paused:not([hidden])', { timeout: 10000 });
    assert.match(await phone.textContent('#paused-hint'), /아이폰에서 Shareview로 돌아와/);
    await ip.waitForSelector('#send-ended:not([hidden])');
    await shot(ip, '09-iphone-send-ended');
    await shot(phone, '10-monitor-iphone-paused');
    await ip.click('#btn-repick');
    await phone.waitForSelector('#paused', { state: 'hidden', timeout: 10000 });
    assert.ok(await framesFlowing(phone), '다시 보낸 뒤 모니터 화면이 움직여야 함');
    step('아이폰이 보낼 때: 정확한 안내, 멈추면 받는 쪽에도 아이폰 안내, "다시 보내기" 한 번으로 이어짐');
    await ip.click('#btn-send-stop');
    await phone.waitForSelector('#wait-host:not([hidden])', { timeout: 10000 });
    await ipCtx.close();

    // ── 3. 잘못된 링크 ──
    await pc.fill('#join-link', 'https://example.com/#r=abc');
    await pc.click('#join-form button[type=submit]');
    await pc.waitForFunction(() => /Shareview 링크가 아니에요/.test(document.querySelector('#toast').textContent));
    step('잘못된 링크 안내');

    assert.deepEqual(problems, [], `브라우저 오류:\n${problems.join('\n')}`);
    console.log('\n모든 테스트 통과\n');
  } finally {
    if (browser) await browser.close();
    if (site) site.close();
    server.kill();
  }
}

main().catch((err) => {
  console.error(`\n테스트 실패: ${err.message}\n`);
  process.exit(1);
});
