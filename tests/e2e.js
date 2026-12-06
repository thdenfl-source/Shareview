#!/usr/bin/env node
/* Shareview 두 기기 연결 자동 테스트
 *
 * 헤드리스 Chromium 으로 "PC"와 "휴대폰"을 따로 띄워 실제 WebRTC 연결까지 확인합니다.
 * 화면 캡처(getDisplayMedia)는 움직이는 캔버스로 대신합니다.
 *
 *   node tests/e2e.js                 # 기본 모드
 *   node tests/e2e.js --local         # 완전 로컬 모드(STUN/TURN 없음)
 *   node tests/e2e.js --shots <폴더>  # 화면 캡처 저장
 *
 * 필요: playwright (npm install --no-save playwright && npx playwright install chromium)
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const assert = require('assert/strict');
const { chromium, devices } = require('playwright');

const LOCAL = process.argv.includes('--local');
const shotsIdx = process.argv.indexOf('--shots');
const SHOTS = shotsIdx > 0 ? process.argv[shotsIdx + 1] : null;
const PORT = Number(process.env.TEST_PORT) || 18000 + Math.floor(Math.random() * 1000);
const PC = `http://localhost:${PORT}`;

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
      const r = await fetch(`${PC}/api/config`);
      if (r.ok) return r.json();
    } catch { /* 아직 안 켜짐 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('서버가 켜지지 않았습니다');
}

const step = (msg) => console.log(`  ✔ ${msg}`);

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ...(LOCAL ? ['--local'] : [])], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let browser;
  const problems = [];
  try {
    const config = await waitForServer();
    if (LOCAL) assert.equal(config.iceServers.length, 0, '로컬 모드에서는 STUN/TURN 이 없어야 함');
    const LAN = config.lanUrls[0] ? config.lanUrls[0].url : `http://127.0.0.1:${PORT}`;
    console.log(`\nShareview e2e  (${LOCAL ? '완전 로컬 모드' : '기본 모드'}, PC=${PC}, 휴대폰=${LAN})`);

    browser = await chromium.launch();
    const watch = (page, name) => {
      page.on('pageerror', (e) => problems.push(`[${name}] ${e.message}`));
      page.on('console', (m) => {
        // 일부러 틀린 코드를 넣는 테스트의 404 는 정상
        if (m.type() === 'error' && !/status of 404/.test(m.text())) problems.push(`[${name}] ${m.text()}`);
      });
    };
    const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };
    const videoReady = () => {
      const v = document.querySelector('#remote');
      return v && v.videoWidth > 0 && !v.paused;
    };

    // ── 1. PC가 화면을 보내고 QR 생성 → 휴대폰이 QR 주소로 접속 ──
    const pcCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await pcCtx.addInitScript(fakeScreen);
    const pc = await pcCtx.newPage();
    watch(pc, 'PC');
    await pc.goto(PC);
    await pc.waitForSelector('#net-chip[data-state="ok"]');
    await shot(pc, '01-pc-home');
    await pc.click('#btn-share');
    await pc.waitForSelector('#view-send:not([hidden])');
    const joinUrl = (await pc.getAttribute('#send-qr', 'aria-label')).replace('QR 코드: ', '');
    const code = (await pc.textContent('#send-code')).replace(/\s/g, '');
    assert.match(joinUrl, /#j=[A-Za-z0-9_-]{16,}$/);
    assert.match(code, /^\d{6}$/);
    assert.ok(joinUrl.startsWith(LAN), 'localhost 로 연 PC의 QR에는 LAN 주소가 들어가야 함');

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
    step('PC: 화면 보내기 시작, QR·코드 생성, QR 해독 확인');

    const phoneCtx = await browser.newContext({ ...devices['Pixel 7'] });
    const phone = await phoneCtx.newPage();
    watch(phone, '휴대폰');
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

    // 두 번째 기기: 6자리 코드로 접속
    const tabCtx = await browser.newContext({ ...devices['iPad Mini'] });
    const tab = await tabCtx.newPage();
    watch(tab, '태블릿');
    await tab.goto(LAN);
    await tab.fill('#join-code', code);
    await tab.click('#join-form button[type=submit]');
    await tab.waitForFunction(videoReady, null, { timeout: 20000 });
    await pc.waitForFunction(() => document.querySelector('#viewer-count').textContent === '2');
    step('태블릿: 코드로 접속, 동시 시청 2대');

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

    // ── 2. 휴대폰이 모니터가 되어 QR 생성 → PC가 코드로 접속해 화면 전송 ──
    await phone.goto(LAN);
    await phone.waitForSelector('#net-chip[data-state="ok"]');
    await phone.click('#btn-monitor');
    await phone.waitForSelector('#wait-host:not([hidden])');
    const code2 = (await phone.textContent('#recv-code')).replace(/\s/g, '');
    assert.match(code2, /^\d{6}$/);
    await shot(phone, '05-phone-monitor-qr');
    step('휴대폰: 모니터 모드, QR·코드 표시');

    await pc.goto(PC);
    await pc.waitForSelector('#net-chip[data-state="ok"]');
    await pc.fill('#join-code', code2);
    await pc.click('#join-form button[type=submit]');
    await pc.waitForSelector('#view-pick:not([hidden])');
    assert.match(await pc.textContent('#pick-title'), /모니터가 기다리고 있어요$/);
    await pc.click('#btn-pick');
    await phone.waitForFunction(videoReady, null, { timeout: 20000 });
    step('PC: 코드 입력 → 화면 선택 → 휴대폰 모니터에 표시');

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

    // ── 3. 잘못된 코드 ──
    await pc.fill('#join-code', '000000');
    await pc.click('#join-form button[type=submit]');
    await pc.waitForFunction(() => /코드가 맞지 않거나/.test(document.querySelector('#toast').textContent));
    step('잘못된 코드 안내');

    assert.deepEqual(problems, [], `브라우저 오류:\n${problems.join('\n')}`);
    console.log('\n모든 테스트 통과\n');
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
}

main().catch((err) => {
  console.error(`\n테스트 실패: ${err.message}\n`);
  process.exit(1);
});
