#!/usr/bin/env node
/* 아이폰 앱(방송 확장)과 웹 모니터가 실제로 이어지는지 — macOS(GitHub Actions)에서 돌린다
 *
 * 아이폰 앱의 보내기 코드(app/ios/ShareviewKit 의 SenderSession)를 Mac 용 검사기(sv-sender-demo)로 실행해,
 * 헤드리스 Chromium 의 웹 모니터에 움직이는 가짜 아이폰 화면(1170×2532)을 보낸다.
 * 연결 정보는 정적 사이트 모드와 같이 암호화해서 server.js 의 /mqtt('공개 중계' 둘)로 주고받는다.
 *
 *   cd app/ios/ShareviewKit && swift build --product sv-sender-demo
 *   node tests/ios-e2e.js --demo app/ios/ShareviewKit/.build/debug/sv-sender-demo
 */
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { chromium } = require('playwright');

const demoIdx = process.argv.indexOf('--demo');
const DEMO = path.resolve(demoIdx > 0 ? process.argv[demoIdx + 1] : 'app/ios/ShareviewKit/.build/debug/sv-sender-demo');
const shotsIdx = process.argv.indexOf('--shots');
const SHOTS = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;
const PORT = Number(process.env.TEST_PORT) || 19000 + Math.floor(Math.random() * 500);
const STATIC_PORT = PORT + 1000;
const SITE = `http://localhost:${STATIC_PORT}/`;
const BROKERS = [`ws://localhost:${PORT}/mqtt`, `ws://127.0.0.1:${PORT}/mqtt`];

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

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/api/config`);
      if (r.ok) return;
    } catch { /* 아직 안 켜짐 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('서버가 켜지지 않았습니다');
}

/** 모니터: WebRTC 연결과 중계 소켓을 기록(다시 불러오기 흉내에 쓴다) */
function trackConnections() {
  const PC = window.RTCPeerConnection;
  window.__pcs = [];
  window.RTCPeerConnection = function RTCPeerConnection(...a) {
    const pc = new PC(...a);
    window.__pcs.push(pc);
    return pc;
  };
  window.RTCPeerConnection.prototype = PC.prototype;
}

/** 검사기(가짜 아이폰)를 띄우고 출력 줄을 모은다 */
function startDemo(link, idFile) {
  const proc = spawn(DEMO, ['--link', link, '--broker', BROKERS[0], '--broker', BROKERS[1], '--id-file', idFile, '--label', 'iPhone'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const d = { proc, lines: [], exited: null, waiters: [] };
  let buf = '';
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      d.lines.push(line);
      if (process.env.DEMO_LOG) console.log(`    [아이폰] ${line}`);
      for (const w of [...d.waiters]) w();
    }
  });
  proc.on('exit', (code) => {
    d.exited = code;
    for (const w of [...d.waiters]) w();
  });
  /** from 번째 줄부터 re 에 맞는 줄을 기다린다 */
  d.waitLine = (re, { from = 0, timeout = 20000 } = {}) => new Promise((resolve, reject) => {
    const check = () => {
      const hit = d.lines.slice(from).find((l) => re.test(l));
      if (hit) { done(); resolve(hit); } else if (d.exited !== null) { done(); reject(new Error(`검사기가 끝났어요(${d.exited}) — ${re} 를 기다리던 중\n${d.lines.slice(-15).join('\n')}`)); }
    };
    const timer = setTimeout(() => { done(); reject(new Error(`검사기 출력 ${re} 를 기다리다 시간 초과\n${d.lines.slice(-15).join('\n')}`)); }, timeout);
    const done = () => { clearTimeout(timer); d.waiters = d.waiters.filter((w) => w !== check); };
    d.waiters.push(check);
    check();
  });
  d.send = (cmd) => proc.stdin.write(`${cmd}\n`);
  d.exit = () => new Promise((resolve) => (d.exited !== null ? resolve(d.exited) : proc.on('exit', resolve)));
  return d;
}

const step = (msg) => console.log(`  ✔ ${msg}`);

async function main() {
  assert.ok(fs.existsSync(DEMO), `검사기가 없어요: ${DEMO} (swift build --product sv-sender-demo)`);
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ALLOW_ORIGINS: `http://localhost:${STATIC_PORT}` },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const site = await staticServer();
  const idFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sv-ios-')), 'device-id');
  let browser;
  let demo;
  const problems = [];
  try {
    await waitForServer();
    console.log(`\nShareview 아이폰 앱 ↔ 웹 모니터  (검사기=${path.relative(process.cwd(), DEMO)})`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|all)_proxy$/i.test(k)));
    browser = await chromium.launch({ env });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await ctx.addInitScript((b) => { window.SHAREVIEW_BROKERS = b; }, BROKERS);
    await ctx.addInitScript(trackConnections);
    const monitor = await ctx.newPage();
    monitor.on('pageerror', (e) => problems.push(`[모니터] ${e.message}`));
    monitor.on('console', (m) => { if (m.type() === 'error' && !/status of 404/.test(m.text())) problems.push(`[모니터] ${m.text()}`); });
    const shot = async (name) => { if (SHOTS) await monitor.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
    const videoReady = () => {
      const v = document.querySelector('#remote');
      return v && v.videoWidth > 0 && !v.paused;
    };
    const frames = () => monitor.evaluate(() => document.querySelector('#remote').getVideoPlaybackQuality().totalVideoFrames);
    const framesFlowing = async () => {
      for (let i = 0; i < 12; i++) {
        const a = await frames();
        await monitor.waitForTimeout(800);
        if ((await frames()) > a) return true;
      }
      return false;
    };

    // ── 1. 모니터가 QR 을 띄우고, 아이폰 앱(검사기)이 그 링크로 보낸다 ──
    await monitor.goto(SITE);
    await monitor.waitForSelector('#net-chip[data-state="ok"]');
    await monitor.click('#btn-monitor');
    await monitor.waitForSelector('#wait-host:not([hidden])');
    const link = (await monitor.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', '');
    assert.match(link, /#r=[A-Za-z0-9_-]{12,32}&k=[A-Za-z0-9_-]{22}&h=r$/);
    demo = startDemo(link, idFile);
    await demo.waitLine(/^LOG id=\S{12} resume=false$/);
    await demo.waitLine(/^LOG joined/);
    await monitor.waitForFunction(videoReady, null, { timeout: 30000 });
    await demo.waitLine(/^STATUS live /);
    assert.ok(await framesFlowing(), '모니터 화면이 움직여야 함');
    const size = await monitor.evaluate(() => {
      const v = document.querySelector('#remote');
      return { w: v.videoWidth, h: v.videoHeight };
    });
    assert.ok(size.h > size.w, `아이폰 화면은 세로로 와야 함 (${size.w}×${size.h})`);
    assert.ok(Math.max(size.w, size.h) <= 1280, `긴 쪽이 1280 이하로 줄어야 함 (${size.w}×${size.h})`);
    assert.ok(Math.abs(size.w / size.h - 1170 / 2532) < 0.03, `화면 비율이 그대로여야 함(잘리지 않게) (${size.w}×${size.h})`);
    const codec = await monitor.evaluate(async () => {
      for (const pc of window.__pcs) {
        if (pc.connectionState !== 'connected') continue;
        const stats = await pc.getStats();
        for (const s of stats.values()) {
          if (s.type === 'inbound-rtp' && s.kind === 'video' && s.codecId) return stats.get(s.codecId).mimeType;
        }
      }
      return '?';
    });
    await shot('ios-01-monitor-receiving');
    step(`아이폰 앱 → 웹 모니터: 암호화 중계로 이어지고 화면이 옴 (${size.w}×${size.h}, ${codec})`);

    // ── 2. 방송 잠시 멈춤 → 모니터에 앱 안내 → 다시 시작 ──
    demo.send('pause');
    await monitor.waitForSelector('#paused:not([hidden])', { timeout: 10000 });
    assert.match(await monitor.textContent('#paused-hint'), /아이폰 화면 보내기가 잠시 멈췄어요/);
    demo.send('resume');
    await monitor.waitForSelector('#paused', { state: 'hidden', timeout: 10000 });
    assert.ok(await framesFlowing(), '다시 시작하면 화면이 움직여야 함');
    step('방송이 잠시 멈추면 모니터에 "아이폰 화면 보내기가 잠시 멈췄어요", 다시 시작하면 이어짐');

    // ── 3. 화면이 그대로일 때(ReplayKit 이 프레임을 주지 않음)도 1초마다 다시 보내 모니터가 멈춘 것처럼 보이지 않는다 ──
    demo.send('still');
    await monitor.waitForTimeout(500);
    assert.ok(await framesFlowing(), '화면이 그대로여도 프레임이 와야 함');
    step('화면이 그대로여도 마지막 화면을 다시 보내 줌');

    // ── 4. 네트워크가 끊긴 것처럼(WebRTC 연결만 닫힘) → 아이폰이 '다시 이어 줘' → 새 연결 ──
    let mark = demo.lines.length;
    demo.send('drop');
    await demo.waitLine(/^LOG rehello$/, { from: mark, timeout: 20000 });
    await demo.waitLine(/^LOG host back/, { from: mark, timeout: 20000 });
    await demo.waitLine(/^LOG connection connected$/, { from: mark, timeout: 30000 });
    await monitor.waitForSelector('#reconnecting', { state: 'hidden', timeout: 20000 });
    await monitor.waitForFunction(videoReady, null, { timeout: 20000 });
    assert.ok(await framesFlowing(), '다시 이은 뒤(화면이 그대로여도) 화면이 와야 함');
    demo.send('move');
    step('연결이 끊기면 아이폰이 스스로 다시 잇고, 화면이 그대로여도 새 연결에 화면이 옴');

    // ── 5. 모니터 페이지가 메모리에서 내려졌다 다시 불러와짐(아이폰 Safari 모니터 등 — '떠남' 글 없이) → back → 아이폰이 곧바로 다시 잇는다 ──
    mark = demo.lines.length;
    await monitor.evaluate(() => {
      WebSocket.prototype.send = () => {};
      BroadcastChannel.prototype.postMessage = () => {};
    });
    await monitor.reload();
    await demo.waitLine(/^LOG host reopened$/, { from: mark, timeout: 20000 });
    await monitor.waitForFunction(videoReady, null, { timeout: 30000 });
    assert.equal((await monitor.getAttribute('#recv-qr', 'aria-label')).replace('QR 코드: ', ''), link, '다시 연 모니터도 같은 QR');
    assert.ok(await framesFlowing(), '모니터를 다시 불러온 뒤에도 화면이 와야 함');
    step('모니터 페이지를 다시 불러와도 아이폰이 곧바로 다시 이음');

    // ── 6. 아이폰에서 방송 끝내기 → 모니터는 QR 을 다시 띄우고, 다시 시작하면 같은 기기 번호로 이어진다 ──
    demo.send('stop');
    assert.equal(await demo.exit(), 0);
    await monitor.waitForSelector('#wait-host:not([hidden])', { timeout: 15000 });
    demo = startDemo(link, idFile);
    await demo.waitLine(/^LOG id=\S{12} resume=true$/);
    await monitor.waitForFunction(videoReady, null, { timeout: 30000 });
    assert.ok(await framesFlowing(), '다시 시작한 방송도 화면이 와야 함');
    step('아이폰이 방송을 끝내면 모니터는 QR로 돌아가고, 다시 시작하면 같은 자리로 이어짐');

    // ── 7. 모니터가 끝내면(✕) 아이폰 방송도 까닭을 보여 주며 끝난다 ──
    await monitor.evaluate(() => document.querySelector('#hud .js-leave').click()); // 조작 막대의 ✕
    await demo.waitLine(/^FINISHED 모니터가 연결을 끝냈어요$/, { timeout: 15000 });
    assert.equal(await demo.exit(), 3);
    step('모니터가 끝내면 아이폰 방송도 "모니터가 연결을 끝냈어요"로 끝남');

    assert.deepEqual(problems, [], `브라우저 오류:\n${problems.join('\n')}`);
    console.log('\n아이폰 앱 연결 시험 통과\n');
  } catch (e) {
    if (demo) console.error(`\n[검사기 마지막 출력]\n${demo.lines.slice(-30).join('\n')}`);
    throw e;
  } finally {
    if (demo && demo.exited === null) demo.proc.kill();
    if (browser) await browser.close();
    site.close();
    server.kill();
  }
}

main().catch((err) => {
  console.error(`\n테스트 실패: ${err.message}\n`);
  process.exit(1);
});
