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
  navigator.mediaDevices.getDisplayMedia = async () => {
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
    return c.captureStream(30);
  };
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
    const device = async (opts, name, { screen = false } = {}) => {
      const ctx = await browser.newContext(opts);
      if (STATIC) await ctx.addInitScript((b) => { window.SHAREVIEW_BROKERS = b; }, BROKERS);
      if (screen) await ctx.addInitScript(fakeScreen);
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

    const sendToMonitor = async (page) => {
      await page.goto(PC);
      await page.waitForSelector('#net-chip[data-state="ok"]');
      await page.fill('#join-link', url2);
      await page.click('#join-form button[type=submit]');
      await page.waitForSelector('#view-pick:not([hidden])');
      assert.match(await page.textContent('#pick-title'), /모니터가 기다리고 있어요$/);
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

    await pc.click('#btn-send-stop');
    await phone.waitForSelector('#wait-host:not([hidden])', { timeout: 10000 });
    step('보내던 PC가 나가면 모니터는 다시 QR 대기');

    await sendToMonitor(pc);
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    step('같은 QR로 다시 보내기');
    await phone.evaluate(() => document.querySelector('#hud .js-leave').click()); // 조작 막대의 ✕
    await pc.waitForSelector('#view-home:not([hidden])', { timeout: 10000 });
    step('모니터가 끝내면 보내던 PC는 처음 화면으로');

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
