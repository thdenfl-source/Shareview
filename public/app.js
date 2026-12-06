/* Shareview — 브라우저 앱
 *
 * 역할
 *   send : 내 화면을 보내는 기기 (getDisplayMedia 로 화면 캡처)
 *   recv : 화면을 받아 보여주는 기기 (모니터)
 *
 * 흐름 (서버 없이 — relay.js)
 *   1) 한 기기가 방을 만들고(호스트) QR 을 띄운다. QR 주소의 # 뒤에 방 이름 · 암호 열쇠 · 호스트 역할이 있다.
 *   2) 다른 기기가 QR 을 찍거나 링크를 열어 들어온다. 역할은 호스트의 반대.
 *   3) 보내는 쪽이 WebRTC offer 를 만들고, 연결 정보(SDP/ICE)는 암호화되어 MQTT 중계로 오간다.
 *      (server.js 로 연 페이지는 오프라인 모드 — 그 PC 의 내장 중계를 쓴다)
 *   4) 영상은 기기 ↔ 기기로 직접 흐른다. 같은 네트워크면 인터넷을 거치지 않는다.
 *   5) 연결이 끊기면(휴대폰이 홈 화면에 갔다 옴 · Wi-Fi 끊김) 손님이 '다시 이어 줘'(rehello)를 보내고,
 *      보내는 쪽이 WebRTC 연결을 새로 만든다. 새 연결은 lid(연결 번호)로 옛 연결과 구별한다.
 *      숨은 탭에서도 감시가 멈추지 않게 박자는 Worker(ticker.js)로 센다.
 */
'use strict';

(() => {
  // ───────────────────────── 기본 도우미 ─────────────────────────
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  const IS_LOCALHOST = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);
  const CAN_SHARE = !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  const CAN_SCAN = !!(window.isSecureContext && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const DEVICE_LABEL = deviceLabel();

  if (window.qrcode) window.qrcode.stringToBytes = window.qrcode.stringToBytesFuncs['UTF-8'];

  const S = {
    config: null,
    session: null, // { room(relay.js), peerId, role, hostRole, isHost }
    shareUrl: null, // 호스트일 때 다른 기기에 줄 링크(QR 내용)
    links: new Map(), // 상대 peerId → { pc, ... }
    labels: new Map(), // 상대 peerId → 기기 이름
    stream: null, // 내가 보내는 화면
    paused: false, // 보내던 화면이 브라우저의 '공유 중지'로 멈춘 상태
    quality: 'auto',
    lanIndex: 0,
    inbox: Promise.resolve(), // 통로 메시지를 순서대로 처리
    receivingFrom: null,
    wakeLock: null,
    timers: { hud: 0 },
    scan: null,
    guest: { badSince: 0, everConnected: false, lastTry: 0 }, // 손님: 호스트와의 연결 상태
    deadLids: new Set(), // 받는 쪽: 이미 버린 연결 번호(늦게 온 옛 신호를 무시)
    sendTitle: '',
    ticking: false,
    seatAt: 0, // 자리를 마지막으로 기억해 둔 때
    wakePending: false,
  };

  /** 연결이 끊겼을 때 기다리고 다시 잇는 시간 (검사에서는 SHAREVIEW_TIMING 으로 줄인다) */
  const TIMING = {
    retry: 5000, // 연결됐던 손님: 이만큼 끊기면 다시 잇기 시작
    retryEvery: 10_000, // 다시 잇기 되풀이 간격
    firstRetry: 12_000, // 처음 연결이 이만큼 안 되면 연결 정보를 다시 주고받는다(중계에서 글이 빠졌을 때)
    giveUpFirst: 40_000, // 처음 연결을 끝내 못 하면 그만둔다
    giveUpGuest: 120_000, // 손님: 호스트가 이만큼 돌아오지 않으면 그만둔다
    giveUpHost: 90_000, // 호스트: 돌아오지 않는 손님을 이만큼 뒤에 정리한다
    stale: 5000, // 이만큼 끊긴 손님 자리는 새로 온 기기에 내줄 수 있다
    seatMaxAge: 180_000, // 페이지를 다시 불러왔을 때 이 안이면 같은 자리로 돌아간다
    ...(window.SHAREVIEW_TIMING || {}),
  };

  const newLid = () => Math.random().toString(36).slice(2, 10);

  function deviceLabel() {
    const ua = navigator.userAgent;
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android 폰' : 'Android 태블릿';
    if (/Windows/.test(ua)) return 'Windows PC';
    if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
    if (/CrOS/.test(ua)) return 'Chromebook';
    if (/Linux/.test(ua)) return 'Linux PC';
    return '기기';
  }

  const DEFAULT_ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

  /** 설정: server.js 로 연 페이지면 오프라인 모드(그 PC 의 내장 중계), 아니면(GitHub Pages 등) 공개 중계 */
  async function loadConfig() {
    try {
      if (/\.github\.io$/i.test(location.hostname)) throw new Error('static'); // Pages 에는 설정 파일이 없다
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 3000);
      const res = await fetch(new URL('api/config', location.href), { signal: ctl.signal, cache: 'no-store' });
      clearTimeout(t);
      const c = res.ok ? await res.json() : null;
      if (c && c.local) {
        const ws = new URL('mqtt', location.href);
        ws.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws.search = '';
        ws.hash = '';
        return { local: true, brokers: [ws.href], iceServers: c.iceServers || [], lanUrls: c.lanUrls || [], maxReceivers: c.maxReceivers || 8 };
      }
    } catch { /* 정적 사이트 — 설정 파일이 없다 */ }
    return {
      local: false,
      brokers: window.SHAREVIEW_BROKERS || window.ShareviewRelay.PUBLIC_BROKERS, // SHAREVIEW_BROKERS: 검사용
      iceServers: DEFAULT_ICE,
      lanUrls: [],
      maxReceivers: 8,
    };
  }

  let toastTimer = 0;
  function toast(msg, kind = 'info') {
    const t = $('#toast');
    t.textContent = msg;
    t.dataset.kind = kind;
    t.hidden = false;
    requestAnimationFrame(() => t.classList.add('show'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), kind === 'error' ? 6000 : 4000);
  }

  function setNet(state, text) {
    const chip = $('#net-chip');
    chip.dataset.state = state;
    chip.textContent = text;
  }

  function showView(name) {
    for (const v of $$('.view')) v.hidden = v.id !== `view-${name}`;
    document.body.dataset.view = name;
    window.scrollTo(0, 0);
  }

  function fmtBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i >= 2 ? 1 : 0)} ${u[i]}`;
  }

  const fmtKbps = (k) => (k >= 1000 ? `${(k / 1000).toFixed(1)} Mbps` : `${Math.round(k)} kbps`);

  // ───────────────────────── QR ─────────────────────────

  /** 캔버스에 QR 그리기. 흰 여백(quiet zone) 4칸 포함 */
  function drawQr(canvas, text, cssSize = 260) {
    if (!window.qrcode) return;
    const qr = window.qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const margin = 4;
    const total = n + margin * 2;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const scale = Math.max(2, Math.floor((cssSize * dpr) / total));
    const px = total * scale;
    canvas.width = px;
    canvas.height = px;
    canvas.style.width = `${px / dpr}px`;
    canvas.style.height = `${px / dpr}px`;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = '#000';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
      }
    }
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `QR 코드: ${text}`);
  }

  /** 다른 기기가 열 기준 주소. 오프라인 모드에서 localhost 로 연 PC라면 LAN 주소를 써야 휴대폰이 찾아온다. */
  function shareBase() {
    if (S.config && S.config.local && IS_LOCALHOST) {
      const lans = S.config.lanUrls || [];
      return lans.length ? `${lans[Math.min(S.lanIndex, lans.length - 1)].url}/` : null;
    }
    return location.origin + location.pathname;
  }

  function joinUrl(fragment) {
    const base = shareBase();
    return base ? `${base}#${fragment}` : null;
  }

  /** 이 페이지와 같은 곳(같은 중계)을 가리키는 주소인가 — 다르면 그 주소로 옮겨 간다 */
  function isOurAddress(url) {
    let u;
    try { u = new URL(url); } catch { return true; } // # 뒤만 붙여 넣은 경우
    if (u.origin === location.origin && u.pathname === location.pathname) return true;
    const lans = (S.config && S.config.local && S.config.lanUrls) || [];
    return lans.some((l) => l.url === u.origin);
  }

  function fillLanPickers() {
    const lans = (S.config && S.config.lanUrls) || [];
    for (const sel of $$('.lan-select')) {
      sel.replaceChildren(...lans.map((l, i) => {
        const o = document.createElement('option');
        o.value = String(i);
        o.textContent = `${l.url.replace(/^https?:\/\//, '')}  (${l.name})`;
        return o;
      }));
      sel.value = String(S.lanIndex);
      sel.closest('.lan-pick').hidden = lans.length < 2;
    }
  }

  function renderLanPanel() {
    const panel = $('#panel-phone');
    if (!IS_LOCALHOST || !S.config.local) return;
    panel.hidden = false;
    const base = shareBase();
    if (base) {
      drawQr($('#lan-qr'), base, 220);
      $('#lan-url').textContent = base;
    } else {
      $('#lan-url').textContent = '이 PC가 Wi-Fi/핫스팟/유선 네트워크에 연결되어 있지 않아요';
    }
  }

  /** 호스트일 때 보여줄 QR·링크 갱신 */
  function renderHostQr() {
    const s = S.session;
    if (!s || !s.isHost) return;
    const url = joinUrl(s.room.fragment);
    S.shareUrl = url;
    const isSend = s.role === 'send';
    const canvas = isSend ? $('#send-qr') : $('#recv-qr');
    $(isSend ? '#send-url' : '#recv-url').textContent = url ? url.replace(/#.*/, '') : '';
    for (const b of $$('.js-share-link')) b.hidden = !navigator.share;
    if (url) drawQr(canvas, url, isSend ? 260 : 380);
    if (isSend) {
      const warn = $('#send-qr-warn');
      warn.hidden = !!url;
      warn.textContent = url ? '' : '이 PC가 네트워크에 연결되어 있지 않아 다른 기기가 접속할 수 없어요.';
    }
  }

  // ───────────────────────── 세션 / 시그널링 ─────────────────────────

  const relayOpts = () => {
    if (!S.config) throw new Error('아직 준비 중이에요. 잠시 후 다시 눌러 주세요');
    return { label: DEVICE_LABEL, brokers: S.config.brokers, plain: S.config.local };
  };

  // ───── 자리 기억: 아이폰 Safari 가 뒤에 둔 페이지를 다시 불러와도 같은 자리로 돌아온다 ─────
  // 이 탭 안(sessionStorage)에만 둔다 — 탭을 닫으면 지워지고, 어떤 서버로도 보내지 않는다.
  const SEAT_KEY = 'shareview:seat';

  /** 손님과 모니터(받는 호스트)만 기억한다. 화면을 보내던 호스트는 다시 열면 화면을 새로 골라야 해서 처음부터 한다 */
  function saveSeat() {
    const s = S.session;
    if (!s || (s.isHost && s.role !== 'recv')) return false;
    const R = s.room;
    try {
      sessionStorage.setItem(SEAT_KEY, JSON.stringify({
        room: R.room, key: R.key, id: R.id, hostRole: R.hostRole, isHost: s.isHost, at: Date.now(),
      }));
      S.seatAt = Date.now();
      return true;
    } catch {
      return false; // 저장소를 못 쓰는 브라우저(사생활 보호 모드 등)
    }
  }

  function clearSeat() {
    S.seatAt = 0;
    try { sessionStorage.removeItem(SEAT_KEY); } catch { /* 저장소를 못 쓰는 브라우저 */ }
  }

  /** 기억해 둔 자리를 한 번만 꺼낸다. 너무 오래됐거나 모양이 이상하면 버린다 */
  function takeSeat() {
    let v = null;
    try { v = JSON.parse(sessionStorage.getItem(SEAT_KEY) || 'null'); } catch { v = null; }
    clearSeat();
    if (!v || typeof v !== 'object' || !(Date.now() - v.at < TIMING.seatMaxAge)) return null;
    const info = window.ShareviewRelay.parseLink(`#r=${v.room}&k=${v.key}&h=${v.hostRole === 'send' ? 's' : 'r'}`);
    if (!info || (v.isHost && info.hostRole !== 'recv')) return null;
    return { info, id: String(v.id || ''), isHost: !!v.isHost };
  }

  /** 페이지를 열 때: 기억해 둔 자리가 있으면 QR 없이 그 자리로 돌아간다 */
  function resumeSeat() {
    const seat = takeSeat();
    if (!seat || !S.config) return false;
    if (seat.isHost) startMonitorHost({ room: seat.info.room, key: seat.info.key, id: seat.id });
    else startJoin(seat.info, seat.id);
    return true;
  }

  function attachRoom(room) {
    room.onstate = () => renderRelayState();
    room.listen((msg) => {
      S.inbox = S.inbox.then(() => onServerMessage(msg)).catch((err) => console.error(err));
    });
    renderRelayState();
  }

  function renderRelayState() {
    const s = S.session;
    if (!s) return;
    const st = s.room.status();
    if (S.config.local) setNet(st.relays ? 'ok' : 'warn', st.relays ? '오프라인 모드 · 연결됨' : '이 PC와 다시 연결 중…');
    else setNet(st.relays ? 'ok' : 'warn', st.relays ? `중계 연결됨 ${st.relays}/${st.total}` : '중계 연결 중…');
  }

  async function createSession(role, resume) {
    const room = await window.ShareviewRelay.create({
      role,
      ...relayOpts(),
      maxGuests: role === 'send' ? S.config.maxReceivers : 1,
      resume,
    });
    S.session = { room, peerId: room.id, role, hostRole: role, isHost: true };
    // 자리가 찼을 때: 연결이 오래 끊긴 손님(또는 들어와서 연결을 시작도 못 한 손님) 자리는 새 기기에 내준다
    room.isStale = (id, g) => {
      const link = S.links.get(id);
      if (!link) return Date.now() - (g.at || 0) > 15_000;
      return !!link.badSince && Date.now() - link.badSince > TIMING.stale;
    };
    attachRoom(room);
    saveSeat();
  }

  async function joinSession(info, id) {
    const room = await window.ShareviewRelay.join(info, { ...relayOpts(), id });
    S.session = { room, peerId: room.id, role: room.role, hostRole: room.hostRole, isHost: false };
    S.guest = { badSince: 0, everConnected: false, lastTry: 0 };
    S.labels.set(room.hostId, room.hostLabel || '기기');
    attachRoom(room);
    saveSeat();
    return { peers: [{ peerId: room.hostId, role: room.hostRole, isHost: true, label: room.hostLabel || '기기' }] };
  }

  function signal(to, data) {
    const s = S.session;
    return s ? s.room.signal(to, data) : Promise.resolve();
  }

  async function onServerMessage(msg) {
    const s = S.session;
    if (!s) return;
    switch (msg.type) {
      case 'peer-joined':
        S.labels.set(msg.peer.peerId, msg.peer.label);
        if (s.role === 'send' && msg.peer.role === 'recv') await connectToReceiver(msg.peer.peerId);
        if (s.role === 'recv' && msg.peer.role === 'send') showGuestWaiting(`${msg.peer.label}에서 화면을 보내는 중…`);
        break;
      case 'peer-left':
        dropLink(msg.peerId);
        S.labels.delete(msg.peerId);
        if (S.session && S.session.role === 'recv' && S.session.isHost && !S.receivingFrom) showHostWaiting();
        break;
      case 'signal':
        await onSignal(msg.from, msg.data || {});
        break;
      case 'peer-rejoined': // 끊겼던 손님이 돌아왔다 — 보내는 쪽이 연결을 새로 만든다
        if (s.role === 'send') await connectToReceiver(msg.peer.peerId);
        break;
      case 'host-back': // 다시 잇기 요청에 호스트가 답했다
        if (s.role === 'send') await connectToReceiver(s.room.hostId);
        break;
      case 'host-reopened': // 모니터 페이지가 다시 열렸다 — 방금 보낸 요청은 옛 페이지로 갔으니 기다리지 않고 곧바로 다시 잇는다
        S.guest.lastTry = 0;
        requestRejoin(true);
        break;
      case 'room-full': // 끊겨 있던 사이 내 자리를 다른 기기가 이어받았다
        endSession(s.hostRole === 'recv' ? '그사이 다른 기기가 이 모니터에 연결했어요'
          : '볼 수 있는 기기 수가 가득 찼어요. 잠시 뒤 QR을 다시 찍어 주세요', 'error');
        break;
      case 'room-closed':
        endSession('상대 기기가 연결을 끝냈어요');
        break;
      default:
        break;
    }
  }

  function endSession(message, kind) {
    const s = S.session;
    if (!s) return;
    S.session = null;
    S.shareUrl = null;
    clearSeat();
    s.room.leave();
    for (const link of S.links.values()) closeLink(link);
    S.links.clear();
    S.labels.clear();
    stopStream();
    stopScan();
    Object.values(S.timers).forEach((t) => { clearTimeout(t); clearInterval(t); });
    S.receivingFrom = null;
    S.deadLids.clear();
    S.guest = { badSince: 0, everConnected: false, lastTry: 0 };
    setPausedNotice(false);
    renderReconnect();
    const remote = $('#remote');
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    remote.srcObject = null;
    remote.muted = true;
    setTapPlay(false);
    releaseWakeLock();
    exitFullscreen();
    setNet('ok', readyText());
    renderViewers();
    showView('home');
    if (message) toast(message, kind);
  }

  // ───────────────────────── WebRTC 연결 ─────────────────────────

  function createLink(remoteId) {
    const pc = new RTCPeerConnection({ iceServers: (S.config && S.config.iceServers) || [] });
    const link = {
      id: remoteId,
      pc,
      lid: null, // 연결 번호 — 보내는 쪽이 정하고, 다시 이을 때마다 바뀐다
      badSince: 0, // 끊긴 시각(포기 판단용 — 숨었다 돌아오면 새로 센다)
      downAt: 0, // 끊긴 시각(안내 표시용)
      everConnected: false,
      pending: [],
      restarts: 0,
      route: null,
      profile: null,
      stats: { lastBytes: 0, lastTs: 0, totalBytes: 0, kbps: 0, w: 0, h: 0, fps: 0, rtt: null },
    };
    S.links.set(remoteId, link);
    pc.onicecandidate = (e) => { if (e.candidate) signal(remoteId, { type: 'candidate', candidate: e.candidate.toJSON(), lid: link.lid }); };
    pc.onconnectionstatechange = () => onLinkState(link);
    pc.oniceconnectionstatechange = () => onLinkState(link);
    if (S.session.role === 'recv') pc.ontrack = (e) => onRemoteTrack(link, e);
    return link;
  }

  function linkState(link) {
    const st = link.pc.connectionState || link.pc.iceConnectionState;
    return st === 'completed' ? 'connected' : st;
  }

  function closeLink(link) {
    try { link.pc.close(); } catch { /* 무시 */ }
  }

  function dropLink(id) {
    const link = S.links.get(id);
    if (!link) return;
    S.links.delete(id);
    closeLink(link);
    renderViewers();
    const s = S.session;
    if (s && s.role === 'recv' && S.receivingFrom === id) {
      S.receivingFrom = null;
      $('#remote').srcObject = null;
      $('#hud').hidden = true;
      setPausedNotice(false);
      if (s.isHost) {
        showHostWaiting();
        toast('보내던 기기의 연결이 끊겼어요. 다시 연결을 기다립니다');
      } else {
        endSession('보내던 기기의 연결이 끊겼어요');
      }
    }
  }

  async function sendOffer(link, iceRestart = false) {
    const offer = await link.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    await link.pc.setLocalDescription(offer);
    await signal(link.id, { type: 'description', description: link.pc.localDescription, lid: link.lid });
  }

  /** 보내는 쪽: 받는 기기와 WebRTC 연결을 (새로) 만든다. 다시 이을 때도 이것을 부른다 */
  async function connectToReceiver(remoteId) {
    if (!S.stream || !S.session) return;
    const prev = S.links.get(remoteId);
    if (prev) dropLink(remoteId);
    const link = createLink(remoteId);
    link.lid = newLid();
    if (prev) { // 다시 잇기: 끊긴 시각과 '연결된 적 있음'을 이어받는다
      link.everConnected = prev.everConnected;
      link.badSince = prev.badSince || (prev.everConnected ? Date.now() : 0);
      link.downAt = prev.downAt || link.badSince;
    }
    for (const track of S.stream.getTracks()) link.pc.addTrack(track, S.stream);
    renderViewers();
    await sendOffer(link);
    if (S.paused) signal(remoteId, pausedSignal());
  }

  async function flushCandidates(link) {
    for (const c of link.pending.splice(0)) {
      await link.pc.addIceCandidate(c).catch((e) => console.warn('candidate', e));
    }
  }

  /** 받는 쪽: 보내는 쪽이 연결을 새로 만들었다(lid 가 바뀜) — 옛 연결을 버리고 새로 받는다. 화면은 새 영상이 올 때까지 그대로 */
  function replaceRecvLink(from, old, lid) {
    if (old) {
      if (old.lid) S.deadLids.add(old.lid);
      if (S.deadLids.size > 50) S.deadLids.delete(S.deadLids.values().next().value);
      closeLink(old);
    }
    const link = createLink(from);
    link.lid = lid || null;
    if (old) {
      link.everConnected = old.everConnected;
      link.badSince = old.badSince || Date.now();
      link.downAt = old.downAt || Date.now();
    }
    return link;
  }

  async function onSignal(from, data) {
    const s = S.session;
    if (data.type === 'reconnect') { // 호스트가 돌아와 보니 연결이 끊겨 있다 — 손님이 다시 잇기를 시작한다
      if (!s.isHost) requestRejoin(true);
      return;
    }
    let link = S.links.get(from);
    const lid = typeof data.lid === 'string' ? data.lid : null;
    if (s.role === 'recv') {
      if (lid && S.deadLids.has(lid)) return; // 버린 연결의 늦은 신호
      // 수신 측은 offer 보다 candidate 가 먼저 도착해도 받을 수 있게 미리 연결 객체를 만든다
      if (!link) link = replaceRecvLink(from, null, lid);
      else if (lid && !link.lid) link.lid = lid;
      else if (lid && link.lid !== lid) link = replaceRecvLink(from, link, lid);
    } else if (link && lid && link.lid && lid !== link.lid) {
      return; // 보내는 쪽: 옛 연결에 대한 답
    }
    if (!link) return;

    if (data.type === 'description') {
      const desc = data.description;
      if (desc.type === 'offer' && s.role === 'recv') {
        await link.pc.setRemoteDescription(desc);
        await flushCandidates(link);
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        await signal(from, { type: 'description', description: link.pc.localDescription, lid: link.lid });
      } else if (desc.type === 'answer' && s.role === 'send') {
        await link.pc.setRemoteDescription(desc);
        await flushCandidates(link);
        applyQuality(link);
      }
    } else if (data.type === 'candidate' && data.candidate) {
      if (link.pc.remoteDescription) {
        await link.pc.addIceCandidate(data.candidate).catch((e) => console.warn('candidate', e));
      } else {
        link.pending.push(data.candidate);
      }
    } else if ((data.type === 'paused' || data.type === 'resumed') && s.role === 'recv') {
      setPausedNotice(data.type === 'paused', data.ios === true, data.app === true);
    }
  }

  /** 받는 쪽: 보내는 기기가 공유를 멈췄다는 안내. 아이폰이 보내던 중이면 무엇을 하면 되는지 알려 준다
   *  ios: 아이폰 Safari(다른 화면으로 가면 멈춤) · app: 아이폰 Shareview 앱(방송이 잠시 멈춤 — 다시 시작되면 저절로 이어짐) */
  function setPausedNotice(on, ios = false, app = false) {
    $('#paused').hidden = !on;
    if (on) {
      $('#paused-hint').textContent = app
        ? '아이폰 화면 보내기가 잠시 멈췄어요. 아이폰에서 다시 시작되면 자동으로 이어집니다'
        : ios
          ? '아이폰이 다른 화면으로 가서 멈췄어요. 아이폰에서 Shareview로 돌아와 ‘▶ 다시 보내기’를 누르면 이어집니다'
          : '보내는 기기에서 다시 시작하면 자동으로 이어집니다';
    }
  }

  const pausedSignal = () => ({ type: 'paused', ios: IS_IOS });

  /** 보내는 쪽: 모든 받는 기기에 멈춤/재개 알리기 */
  function broadcastShareState() {
    for (const link of S.links.values()) signal(link.id, S.paused ? pausedSignal() : { type: 'resumed' });
  }

  function onLinkState(link) {
    const st = linkState(link);
    if (st === 'connected') {
      link.restarts = 0;
      link.badSince = 0;
      link.downAt = 0;
      link.everConnected = true;
    }
    if (st === 'failed' && S.session && S.session.role === 'send' && link.restarts < 3) {
      link.restarts += 1;
      sendOffer(link, true).catch((e) => console.warn('ice restart', e));
    }
    renderViewers();
    renderReconnect();
  }

  function onRemoteTrack(link, e) {
    const video = $('#remote');
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (video.srcObject !== stream) video.srcObject = stream;
    S.receivingFrom = link.id;
    playRemote();
    $('#wait-host').hidden = true;
    $('#wait-guest').hidden = true;
    $('#btn-sound').hidden = stream.getAudioTracks().length === 0;
    stream.onaddtrack = () => { $('#btn-sound').hidden = stream.getAudioTracks().length === 0; };
    $('#btn-pip').hidden = !canPip(video);
    setupMediaSession();
    renderReconnect();
    showHud();
    requestWakeLock();
  }

  // ───────────────────────── 화질 / 연결 경로 ─────────────────────────

  const PROFILES = {
    sharp: { maxBitrate: 6_000_000, maxFramerate: 30, scale: 1, degradation: 'maintain-resolution' },
    smooth: { maxBitrate: 8_000_000, maxFramerate: 30, scale: 1, degradation: 'maintain-framerate' },
    saver: { maxBitrate: 500_000, maxFramerate: 8, scale: 2, degradation: 'maintain-resolution' },
    remote: { maxBitrate: 1_500_000, maxFramerate: 15, scale: 1, degradation: 'balanced' },
  };

  function profileName(link) {
    if (S.quality !== 'auto') return S.quality;
    // 경로를 알기 전에는 데이터를 아끼는 쪽으로 시작하고, 로컬로 확인되면 올린다
    return link.route && link.route.kind === 'local' ? 'sharp' : 'remote';
  }

  async function applyQuality(link) {
    const name = profileName(link);
    if (link.profile === name) return;
    const p = PROFILES[name];
    const sender = link.pc.getSenders().find((x) => x.track && x.track.kind === 'video');
    if (!sender) return;
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return; // 아직 협상 전
    for (const enc of params.encodings) {
      enc.maxBitrate = p.maxBitrate;
      enc.maxFramerate = p.maxFramerate;
      enc.scaleResolutionDownBy = p.scale;
    }
    try {
      params.degradationPreference = p.degradation;
      await sender.setParameters(params);
    } catch {
      try {
        delete params.degradationPreference;
        await sender.setParameters(params);
      } catch (e) {
        console.warn('setParameters', e);
        return;
      }
    }
    link.profile = name;
  }

  function setContentHint() {
    const vt = S.stream && S.stream.getVideoTracks()[0];
    if (vt && 'contentHint' in vt) vt.contentHint = S.quality === 'smooth' ? 'motion' : 'detail';
  }

  function isLocalAddress(a) {
    if (!a) return false;
    a = String(a).toLowerCase();
    if (a.endsWith('.local')) return true; // mDNS 로 가려진 같은 네트워크 주소
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(a)) return true;
    if (/^(fe80:|fc|fd)/.test(a)) return true;
    return false;
  }

  function samePrefix64(a, b) {
    if (!a || !b || !a.includes(':') || !b.includes(':')) return false;
    const head = (x) => x.toLowerCase().split(':').slice(0, 4);
    const ha = head(a);
    const hb = head(b);
    return !ha.includes('') && !hb.includes('') && ha.join(':') === hb.join(':');
  }

  const ROUTES = {
    local: { kind: 'local', short: '로컬 직접', long: '로컬 직접 연결 · 모바일 데이터 사용 안 함' },
    p2p: { kind: 'p2p', short: '인터넷 P2P', long: '인터넷 직접 연결(P2P) · 데이터 사용' },
    relay: { kind: 'relay', short: '중계 서버', long: '중계(TURN) 서버 경유 · 데이터 사용' },
    cellular: { kind: 'relay', short: '모바일 데이터', long: '이 기기의 모바일 데이터로 연결됨' },
  };

  function classifyRoute(local, remote) {
    if (!local || !remote) return null;
    if (local.candidateType === 'relay' || remote.candidateType === 'relay') return ROUTES.relay;
    if (local.networkType === 'cellular') return ROUTES.cellular;
    const ra = remote.address || remote.ip;
    const la = local.address || local.ip;
    if (ra) {
      if (isLocalAddress(ra) || samePrefix64(la, ra)) return ROUTES.local;
      return ROUTES.p2p;
    }
    // 주소가 가려진 경우: 상대가 host 후보(같은 네트워크에서만 닿는 주소)면 로컬
    if (remote.candidateType === 'host') return ROUTES.local;
    if (local.candidateType === 'host' && isLocalAddress(la)) return ROUTES.local;
    return ROUTES.p2p;
  }

  async function pollStats(link) {
    if (linkState(link) !== 'connected') return;
    const report = await link.pc.getStats();
    let pair = null;
    let transport = null;
    let video = null;
    report.forEach((st) => {
      if (st.type === 'transport' && st.selectedCandidatePairId) transport = st;
    });
    if (transport) pair = report.get(transport.selectedCandidatePairId);
    if (!pair) {
      report.forEach((st) => {
        if (!pair && st.type === 'candidate-pair' && (st.selected || (st.nominated && st.state === 'succeeded'))) pair = st;
      });
    }
    const wantType = S.session.role === 'recv' ? 'inbound-rtp' : 'outbound-rtp';
    report.forEach((st) => {
      if (st.type === wantType && (st.kind || st.mediaType) === 'video') {
        if (!video || (st.bytesSent || st.bytesReceived || 0) > (video.bytesSent || video.bytesReceived || 0)) video = st;
      }
    });

    const src = transport && transport.bytesSent != null ? transport : pair;
    const bytes = src ? (src.bytesSent || 0) + (src.bytesReceived || 0) : 0;
    const now = performance.now();
    const st = link.stats;
    if (st.lastTs && bytes >= st.lastBytes) st.kbps = ((bytes - st.lastBytes) * 8) / (now - st.lastTs);
    st.lastBytes = bytes;
    st.lastTs = now;
    st.totalBytes = bytes;
    if (video) {
      st.w = video.frameWidth || 0;
      st.h = video.frameHeight || 0;
      st.fps = video.framesPerSecond || 0;
    }
    st.rtt = pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;

    if (pair) {
      const route = classifyRoute(report.get(pair.localCandidateId), report.get(pair.remoteCandidateId));
      if (route && (!link.route || link.route.kind !== route.kind)) {
        link.route = route;
        if (S.session.role === 'send') applyQuality(link);
      }
    }
  }

  /**
   * 1초마다: 연결 상태 감시.
   *  · 손님: 호스트와의 연결이 끊기면 '다시 이어 줘'(rehello)를 보낸다. 오래 못 이으면 그만둔다.
   *  · 호스트: 돌아오지 않는 손님은 TIMING.giveUpHost 뒤에 정리한다(그 전에 돌아오면 그대로 이어진다).
   */
  function checkHealth() {
    const s = S.session;
    if (!s) return;
    const now = Date.now();
    for (const link of [...S.links.values()]) {
      if (linkState(link) === 'connected') {
        link.badSince = 0;
        link.downAt = 0;
        link.everConnected = true;
        continue;
      }
      if (!link.badSince) link.badSince = now;
      if (!link.downAt) link.downAt = now; // 안내 표시용(돌아와도 다시 세지 않는다)
      if (s.isHost && now - link.badSince > (link.everConnected ? TIMING.giveUpHost : TIMING.giveUpFirst + 5000)) peerGone(link);
    }
    if (!S.session || s.isHost) return;

    const g = S.guest;
    const link = S.links.get(s.room.hostId);
    if (link && linkState(link) === 'connected') {
      g.badSince = 0;
      g.everConnected = true;
      return;
    }
    if (!g.badSince) g.badSince = now;
    const bad = now - g.badSince;
    if (bad > (g.everConnected ? TIMING.giveUpGuest : TIMING.giveUpFirst)) {
      endSession(g.everConnected ? '상대 기기와 연결이 끊겼어요. QR을 다시 찍어 주세요'
        : '직접 연결을 만들지 못했어요. 두 기기를 같은 Wi-Fi에 연결해 보세요', 'error');
      return;
    }
    const first = g.everConnected ? TIMING.retry : TIMING.firstRetry;
    const every = g.everConnected ? TIMING.retryEvery : TIMING.firstRetry;
    if (bad > first && now - g.lastTry > every) requestRejoin();
  }

  /** 손님: 호스트에게 '다시 이어 줘'. 너무 자주 보내지 않는다(연결을 새로 만드는 중에 또 만들지 않게) */
  function requestRejoin(force = false) {
    const s = S.session;
    if (!s || s.isHost) return;
    const now = Date.now();
    if (now - S.guest.lastTry < (force ? 3000 : 0)) return;
    S.guest.lastTry = now;
    s.room.rehello();
  }

  function peerGone(link) {
    const s = S.session;
    if (!s) return;
    const label = S.labels.get(link.id) || '상대 기기';
    s.room.guests.delete(link.id); // 다시 들어올 수 있게
    if (!link.everConnected) toast(`'${label}' 기기와 직접 연결을 만들지 못했어요. 같은 Wi-Fi에서 다시 해 보세요`, 'error');
    onServerMessage({ type: 'peer-left', peerId: link.id });
  }

  /** 끊김 안내: 받는 화면에는 '다시 연결하는 중', 모니터로 보내는 PC에는 제목으로 */
  function renderReconnect() {
    const s = S.session;
    let show = false;
    if (s && s.role === 'recv' && S.receivingFrom) {
      const link = S.links.get(S.receivingFrom);
      show = !link || (linkState(link) !== 'connected' && !!link.downAt && Date.now() - link.downAt > 1500);
    }
    $('#reconnecting').hidden = !show;
    $('#btn-reconnect-qr').hidden = !(show && s.isHost);
    if (show) setPausedNotice(false);
    if (s && s.role === 'send' && !s.isHost && S.sendTitle) {
      const link = S.links.get(s.room.hostId);
      const bad = S.guest.everConnected && (!link || linkState(link) !== 'connected');
      $('#send-title').textContent = bad ? '모니터와 다시 연결하는 중…' : S.sendTitle;
    }
  }

  /** 1초 박자(Worker — 숨은 탭에서도 늦어지지 않는다). 감시는 통계 조회가 늦어져도 매번 돈다 */
  async function onTick() {
    if (!S.session) return;
    if (Date.now() - S.seatAt > 5000) saveSeat(); // 언제 사라졌는지 알 수 있게 자리 기억을 새로 한다
    checkHealth();
    renderReconnect();
    if (!S.session || S.ticking) return;
    S.ticking = true;
    try {
      for (const link of [...S.links.values()]) {
        try { await pollStats(link); } catch { /* 연결 종료 중 */ }
      }
      renderViewers();
      renderHudInfo();
    } finally {
      S.ticking = false;
    }
  }

  /** 화면이 다시 보일 때 · 네트워크가 돌아왔을 때 */
  function onWake() {
    const s = S.session;
    if (!s) return;
    s.room.wake(); // 중계에 곧바로 다시 붙는다(잠든 사이 끊긴 소켓)
    // 숨어 있던(멈춰 있던) 시간은 '끊긴 시간'으로 세지 않는다 — 돌아오자마자 포기하지 않게
    const now = Date.now();
    for (const link of S.links.values()) if (link.badSince) link.badSince = now;
    if (S.guest.badSince) {
      S.guest.badSince = now;
      S.guest.lastTry = 0;
    }
    // 돌아와 보니 끊겨 있으면 기다리지 않고 바로 다시 잇기 시작
    const broken = (link) => !link || ['closed', 'failed', 'disconnected'].includes(linkState(link));
    if (s.isHost) {
      for (const link of S.links.values()) if (link.everConnected && broken(link)) signal(link.id, { type: 'reconnect' });
    } else if (S.guest.everConnected && broken(S.links.get(s.room.hostId))) {
      requestRejoin(true);
    }
    // iPhone 등은 백그라운드에 다녀오면 영상을 멈춰 둔다 — 연결이 살아 있으면 바로 다시 재생
    if (S.receivingFrom) playRemote();
    // 보내던 화면이 멈춰 있으면(아이폰이 다른 앱에 다녀옴 등) '다시 보내기'를 바로 눈앞에
    if (s.role === 'send' && S.paused) $('#send-ended').scrollIntoView({ block: 'center', behavior: 'smooth' });
    requestWakeLock();
    onTick();
  }

  // ───────────────────────── 보내기(send) ─────────────────────────

  async function pickScreen() {
    // displaySurface: 'monitor' → 고르기 창이 '전체 화면' 쪽으로 열린다(바탕화면까지 보내려면 전체 화면이어야 한다)
    const video = { displaySurface: 'monitor', frameRate: { ideal: 30, max: 30 }, width: { max: 3840 }, height: { max: 2160 } };
    const extra = { selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'include' };
    const wantAudio = !!navigator.userAgentData; // Chromium 계열(Chrome/Edge)만 화면 소리 캡처 지원
    try {
      try {
        return await navigator.mediaDevices.getDisplayMedia({ video, audio: wantAudio, ...extra });
      } catch (e) {
        if (e.name !== 'TypeError' && e.name !== 'NotSupportedError') throw e;
        return await navigator.mediaDevices.getDisplayMedia({ video }); // 소리 캡처를 지원하지 않는 브라우저
      }
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'AbortError') toast('화면 선택이 취소되었어요');
      else toast(`화면을 가져올 수 없어요: ${e.message}`, 'error');
      return null;
    }
  }

  function setStream(stream) {
    stopStream();
    S.stream = stream;
    setContentHint();
    $('#preview').srcObject = stream;
    $('#send-ended').hidden = true;
    const vt = stream.getVideoTracks()[0];
    renderSendTip(vt);
    if (vt) {
      vt.addEventListener('ended', () => {
        if (S.stream !== stream) return;
        $('#send-ended').hidden = false;
        S.paused = true;
        broadcastShareState();
      });
    }
  }

  /** 무엇을 보내는지에 따라: 바탕화면으로 가도 계속 보내지는지 알려 준다 */
  function renderSendTip(vt) {
    const tip = $('#send-tip');
    $('#ios-full-guide').hidden = !IS_IOS;
    if (IS_IOS) {
      // 아이폰·아이패드 브라우저는 Safari 가 앞에 있을 때만 화면을 넘겨준다(다른 앱으로 가면 캡처가 끝난다)
      tip.textContent = IOS_SEND_NOTE;
      tip.classList.add('warn');
      return;
    }
    const surface = vt && vt.getSettings ? vt.getSettings().displaySurface : '';
    const TIPS = {
      monitor: ['🖥️ 전체 화면을 보내는 중이에요. 이 창을 최소화하고 바탕화면이나 다른 프로그램으로 가도 계속 보내져요. Shareview 탭은 닫지 마세요.', ''],
      window: ['🪟 창 하나만 보내는 중이에요. 그 창을 최소화하면 받는 쪽 화면이 멈춰요. 바탕화면까지 보내려면 🔄 화면 바꾸기 → "전체 화면"을 고르세요.', 'warn'],
      browser: ['🌐 브라우저 탭 하나만 보내는 중이에요. 바탕화면과 다른 창은 보이지 않아요. 바탕화면까지 보내려면 🔄 화면 바꾸기 → "전체 화면"을 고르세요.', 'warn'],
    };
    const [text, kind] = TIPS[surface] || ['💡 이 창을 최소화하거나 다른 프로그램을 써도 계속 보내져요. Shareview 탭은 닫지 마세요.', ''];
    tip.textContent = text;
    tip.classList.toggle('warn', kind === 'warn');
  }

  const IOS_SEND_NOTE = '📱 아이폰 브라우저는 Shareview 화면이 떠 있는 동안만 보낼 수 있어요. 홈 화면·다른 앱·다른 탭으로 가면 멈추고, 돌아와서 ▶ 다시 보내기를 누르면 같은 연결로 이어져요.';

  function stopStream() {
    if (S.stream) for (const t of S.stream.getTracks()) t.stop();
    S.stream = null;
    S.paused = false;
    $('#preview').srcObject = null;
  }

  /** 연결을 끊지 않고 보낼 화면만 교체 */
  async function changeScreen() {
    const stream = await pickScreen();
    if (!stream) return;
    const wasPaused = S.paused;
    const old = S.stream;
    const vt = stream.getVideoTracks()[0];
    const at = stream.getAudioTracks()[0] || null;
    for (const link of S.links.values()) {
      for (const tr of link.pc.getTransceivers()) {
        const kind = tr.receiver && tr.receiver.track ? tr.receiver.track.kind : null;
        if (kind === 'video') await tr.sender.replaceTrack(vt).catch(() => {});
        else if (kind === 'audio') await tr.sender.replaceTrack(at).catch(() => {});
      }
    }
    S.stream = null; // stopStream 이 새 화면을 끄지 않도록 먼저 비운다
    if (old) for (const t of old.getTracks()) t.stop();
    setStream(stream);
    if (wasPaused) broadcastShareState(); // setStream 에서 paused 가 풀렸으므로 '재개'를 보냄
    toast(wasPaused ? '화면 공유를 다시 시작했어요' : '보내는 화면을 바꿨어요');
  }

  function renderViewers() {
    const list = $('#viewers');
    const s = S.session;
    if (!s || s.role !== 'send') return;
    const links = [...S.links.values()];
    $('#viewer-count').textContent = String(links.length);
    if (!links.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = s.isHost ? '아직 연결된 기기가 없어요 — QR을 찍어 보세요' : '모니터와 연결하는 중…';
      list.replaceChildren(li);
      return;
    }
    const STATE_TEXT = { new: '준비', connecting: '연결 중', checking: '연결 중', connected: '연결됨', disconnected: '다시 연결 중', failed: '다시 연결 중', closed: '끊김' };
    list.replaceChildren(...links.map((link) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = S.labels.get(link.id) || '기기';
      const state = document.createElement('span');
      state.className = 'state';
      const st = linkState(link);
      state.dataset.state = st;
      state.textContent = STATE_TEXT[st] || st;
      li.append(name, state);
      if (link.route) {
        const b = document.createElement('span');
        b.className = 'route-badge';
        b.dataset.kind = link.route.kind;
        b.textContent = link.route.short;
        b.title = link.route.long;
        li.append(b);
      }
      if (st === 'connected') {
        const meta = document.createElement('span');
        meta.className = 'meta';
        const x = link.stats;
        meta.textContent = `${x.w && x.h ? `${x.w}×${x.h} · ` : ''}${fmtKbps(x.kbps)} · 누적 ${fmtBytes(x.totalBytes)}`;
        li.append(meta);
      }
      return li;
    }));
  }

  async function startShareHost() {
    if (!CAN_SHARE) return;
    const stream = await pickScreen();
    if (!stream) return;
    setStream(stream);
    try {
      await createSession('send');
    } catch (e) {
      stopStream();
      toast(e.message, 'error');
      return;
    }
    $('#send-qr-card').hidden = false;
    S.sendTitle = '';
    $('#send-title').textContent = '화면을 보내는 중';
    showView('send');
    renderHostQr();
    renderViewers();
    requestWakeLock(); // 이 창이 보이는 동안 PC 화면이 꺼지지 않게
  }

  async function joinAsSender(info, stream, id) {
    setStream(stream);
    $('#pick-title').textContent = '모니터에 연결하는 중…';
    $('#btn-pick').disabled = true;
    let r;
    try {
      r = await joinSession(info, id);
    } catch (e) {
      stopStream();
      toast(e.message, 'error');
      showView('home');
      return;
    } finally {
      $('#btn-pick').disabled = false;
    }
    $('#send-qr-card').hidden = true;
    const host = r.peers.find((p) => p.role === 'recv');
    S.sendTitle = host ? `${host.label}에 보내는 중` : '화면을 보내는 중';
    $('#send-title').textContent = S.sendTitle;
    showView('send');
    renderViewers();
    requestWakeLock();
    if (host) await connectToReceiver(host.peerId);
  }

  // ───────────────────────── 받기(recv, 모니터) ─────────────────────────

  function showHostWaiting() {
    showView('recv');
    $('#wait-host').hidden = false;
    $('#wait-guest').hidden = true;
    $('#hud').hidden = true;
    renderHostQr();
  }

  function showGuestWaiting(text) {
    if (S.receivingFrom) return;
    showView('recv');
    $('#wait-host').hidden = true;
    $('#wait-guest').hidden = false;
    $('#wait-guest-text').textContent = text || '화면을 기다리는 중…';
  }

  /** resume: 페이지를 다시 불러온 모니터가 같은 방(같은 QR)으로 다시 열 때 */
  async function startMonitorHost(resume) {
    requestWakeLock(); // 버튼을 누른 순간에 먼저(아래에서 중계를 기다리는 사이 허락이 사라질 수 있다)
    try {
      await createSession('recv', resume);
    } catch (e) {
      releaseWakeLock();
      toast(e.message, 'error');
      return;
    }
    showHostWaiting();
    requestWakeLock();
  }

  async function joinAsReceiver(info, id) {
    showGuestWaiting(id ? '다시 연결하는 중…' : '연결하는 중…');
    requestWakeLock();
    let r;
    try {
      r = await joinSession(info, id);
    } catch (e) {
      releaseWakeLock();
      toast(e.message, 'error');
      showView('home');
      return;
    }
    showGuestWaiting(`${r.peers[0].label}에서 화면을 받는 중…`);
    requestWakeLock();
  }

  function showHud() {
    const hud = $('#hud');
    if (!S.receivingFrom) return;
    hud.hidden = false;
    clearTimeout(S.timers.hud);
    if ($('#hud-info').hidden) S.timers.hud = setTimeout(() => { hud.hidden = true; }, 3500);
  }

  function renderHudInfo() {
    const s = S.session;
    if (!s || s.role !== 'recv' || !S.receivingFrom) return;
    const link = S.links.get(S.receivingFrom);
    if (!link) return;
    const badge = $('#hud-route');
    badge.dataset.kind = link.route ? link.route.kind : '';
    badge.textContent = link.route ? link.route.short : '확인 중';
    const info = $('#hud-info');
    if (info.hidden) return;
    const x = link.stats;
    const rows = [
      ['보내는 기기', S.labels.get(link.id) || '기기'],
      ['연결 경로', link.route ? link.route.long : '확인 중'],
      ['해상도', x.w && x.h ? `${x.w} × ${x.h}` : '-'],
      ['프레임', x.fps ? `${Math.round(x.fps)} fps` : '-'],
      ['수신 속도', fmtKbps(x.kbps)],
      ['지연(왕복)', x.rtt != null ? `${x.rtt} ms` : '-'],
      ['누적 전송량', fmtBytes(x.totalBytes)],
    ];
    info.replaceChildren(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      return [dt, dd];
    }));
  }

  /** 받은 화면 재생. 아이폰 저전력 모드 등에서 자동 재생이 막히면 '탭해서 보기'를 띄운다 */
  function playRemote() {
    const v = $('#remote');
    if (!v.srcObject) return;
    const p = v.play();
    if (p && p.then) {
      p.then(() => setTapPlay(false), (e) => {
        if (e && e.name === 'NotAllowedError' && v.paused && v.srcObject) setTapPlay(true);
      });
    }
  }

  function setTapPlay(on) {
    $('#tap-play').hidden = !on;
  }

  async function tapToPlay() {
    const v = $('#remote');
    requestWakeLock();
    try {
      await v.play(); // 사용자가 탭한 순간이라 저전력 모드에서도 재생이 허락된다
      setTapPlay(false);
    } catch {
      toast('화면을 재생하지 못했어요. 저전력 모드를 끄거나 페이지를 새로 고쳐 주세요', 'error');
    }
  }

  const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;

  function exitFullscreen() {
    try {
      if (fullscreenElement()) {
        const r = document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen();
        if (r && r.catch) r.catch(() => {});
      }
      const v = $('#remote');
      if (v.webkitDisplayingFullscreen && v.webkitExitFullscreen) v.webkitExitFullscreen();
    } catch { /* 이미 나옴 */ }
  }

  /**
   * 전체 화면. 아이폰 Safari 는 화면 요소 전체 화면을 지원하지 않고 동영상만 전체 화면이 된다
   * — 그때는 아이폰 기본 동영상 화면으로 띄운다(나오면 다시 재생).
   */
  async function toggleFullscreen() {
    const stage = $('#stage');
    const video = $('#remote');
    if (fullscreenElement()) {
      exitFullscreen();
      return;
    }
    if (document.fullscreenEnabled || document.webkitFullscreenEnabled) {
      try {
        if (stage.requestFullscreen) await stage.requestFullscreen({ navigationUI: 'hide' });
        else await stage.webkitRequestFullscreen();
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (w && h && screen.orientation && screen.orientation.lock) {
          screen.orientation.lock(w >= h ? 'landscape' : 'portrait').catch(() => {});
        }
        return;
      } catch { /* 아래 동영상 전체 화면으로 */ }
    }
    try {
      if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen(); // iPhone Safari
        return;
      }
    } catch { /* 아직 영상이 준비되지 않음 */ }
    toast('이 브라우저에서는 전체 화면을 쓸 수 없어요');
  }

  /** 화면 꺼짐 방지. 보이는 동안만 가능하고, 브라우저에 따라 사용자가 탭한 순간에만 허락되기도 한다 */
  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || S.wakeLock || S.wakePending || document.visibilityState !== 'visible') return;
    S.wakePending = true;
    try {
      const lock = await navigator.wakeLock.request('screen');
      S.wakeLock = lock;
      lock.addEventListener('release', () => { if (S.wakeLock === lock) S.wakeLock = null; });
    } catch { /* https 가 아니거나 미지원 · 거절 */ } finally {
      S.wakePending = false;
    }
  }

  function releaseWakeLock() {
    if (S.wakeLock) S.wakeLock.release().catch(() => {});
    S.wakeLock = null;
  }

  // 작은 창(PiP): 받는 휴대폰에서 다른 앱을 쓰면서도 PC 화면을 계속 본다
  // 홈 화면에 추가한 웹 앱(아이폰)에서는 작은 창이 동작하지 않는다
  const canPip = (v) => !(IS_IOS && navigator.standalone) &&
    !!((document.pictureInPictureEnabled && !v.disablePictureInPicture) ||
      (v.webkitSupportsPresentationMode && v.webkitSupportsPresentationMode('picture-in-picture')));
  const PIP_FAIL = IS_IOS
    ? '아이폰에서는 실시간 화면을 작은 창으로 띄우지 못할 때가 있어요. Safari를 앞에 둔 채로 봐 주세요'
    : '이 브라우저에서는 작은 창으로 볼 수 없어요';

  async function togglePip() {
    const v = $('#remote');
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (v.webkitPresentationMode === 'picture-in-picture') {
        v.webkitSetPresentationMode('inline');
      } else if (v.requestPictureInPicture) {
        await v.requestPictureInPicture();
      } else if (v.webkitSetPresentationMode) {
        v.webkitSetPresentationMode('picture-in-picture');
        setTimeout(() => { if (S.receivingFrom && v.webkitPresentationMode !== 'picture-in-picture') toast(PIP_FAIL); }, 1500);
      }
    } catch {
      toast(PIP_FAIL);
    }
  }

  /** Chrome: 탭을 벗어날 때 작은 창으로 자동 전환을 허락하는 브라우저면 쓴다 */
  function setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler('enterpictureinpicture', () => {
        const v = $('#remote');
        if (S.receivingFrom && v.requestPictureInPicture && !document.pictureInPictureElement) v.requestPictureInPicture().catch(() => {});
      });
    } catch { /* 지원하지 않는 동작 */ }
  }

  // ───────────────────────── 참여(QR/링크) ─────────────────────────

  /** QR·링크 글로 들어간다. 다른 곳(다른 서버)의 링크면 그 주소로 옮겨 간다 */
  function joinFromText(text) {
    const info = window.ShareviewRelay.parseLink(text);
    if (!info) return false;
    if (/^https?:\/\//i.test(String(text).trim()) && !isOurAddress(String(text).trim())) {
      location.href = String(text).trim();
      return true;
    }
    if (S.session) endSession();
    startJoin(info);
    return true;
  }

  /** id: 페이지를 다시 불러와 원래 자리로 돌아갈 때 */
  async function startJoin(info, id) {
    if (info.hostRole === 'send') {
      await joinAsReceiver(info, id);
      return;
    }
    // 상대가 모니터 → 내가 화면을 보내야 함
    // 아이폰: Shareview 앱(방송 확장)이 있으면 앱으로 보내는 편이 낫다 — 다른 앱으로 가도 끊기지 않는다
    $('#pick-app').hidden = !IS_IOS;
    $('#btn-open-app').href = IS_IOS ? `shareview://open#r=${info.room}&k=${info.key}&h=r` : '#';
    $('#btn-pick').hidden = !CAN_SHARE;
    if (!CAN_SHARE && !IS_IOS) {
      toast(IS_MOBILE
        ? '휴대폰 브라우저는 화면 보내기를 지원하지 않아요. PC에서 연결하거나 앱 버전을 이용해 주세요'
        : '이 주소에서는 화면 캡처가 막혀 있어요. localhost 나 https 주소로 열어 주세요', 'error');
      showView('home');
      return;
    }
    $('#pick-title').textContent = id ? '모니터와 다시 연결하려면 보낼 화면을 골라 주세요' : '모니터가 기다리고 있어요';
    showView('pick');
    $('#btn-pick').onclick = async () => {
      const stream = await pickScreen(); // 버튼 클릭(사용자 동작) 안에서 바로 호출해야 함
      if (stream) await joinAsSender(info, stream, id);
    };
  }

  // ───────────────────────── QR 스캔 ─────────────────────────

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      if ($(`script[src="${src}"]`)) return resolve();
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`${src} 를 불러오지 못했어요`));
      document.head.append(s);
    });
  }

  async function startScan() {
    showView('scan');
    const video = $('#scan-video');
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e) {
      toast(e.name === 'NotAllowedError' ? '카메라 권한이 필요해요' : '카메라를 열 수 없어요', 'error');
      showView('home');
      return;
    }
    const scan = { stream, active: true, timer: 0 };
    S.scan = scan;
    video.srcObject = stream;
    await video.play().catch(() => {});

    let detector = null;
    if ('BarcodeDetector' in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      } catch { /* 미지원 */ }
    }
    if (!detector) {
      try { await loadScript('vendor/jsQR.js'); } catch (e) { toast(e.message, 'error'); }
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = async () => {
      if (!scan.active) return;
      let text = null;
      try {
        if (video.readyState >= 2) {
          if (detector) {
            const codes = await detector.detect(video);
            if (codes[0]) text = codes[0].rawValue;
          } else if (window.jsQR) {
            const k = Math.min(1, 800 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.round(video.videoWidth * k);
            canvas.height = Math.round(video.videoHeight * k);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
            if (code) text = code.data;
          }
        }
      } catch { /* 다음 프레임 */ }
      if (!scan.active) return;
      if (text && onScanned(text, scan)) return;
      scan.timer = setTimeout(tick, 160);
    };
    tick();
  }

  function stopScan() {
    const scan = S.scan;
    if (!scan) return;
    scan.active = false;
    clearTimeout(scan.timer);
    for (const t of scan.stream.getTracks()) t.stop();
    $('#scan-video').srcObject = null;
    S.scan = null;
  }

  /** @returns {boolean} 처리했으면 true (스캔 종료) */
  function onScanned(text, scan) {
    if (window.ShareviewRelay.parseLink(text)) {
      stopScan();
      joinFromText(text);
      return true;
    }
    if (scan.lastOther !== text) {
      scan.lastOther = text; // 같은 QR로 안내가 반복되지 않게
      if (/^WIFI:/i.test(text)) toast('Wi-Fi QR이에요. 휴대폰 기본 카메라 앱으로 찍으면 Wi-Fi에 연결됩니다');
      else toast('Shareview QR이 아니에요');
    }
    return false;
  }

  // ───────────────────────── Wi-Fi QR ─────────────────────────

  function wifiQrText(ssid, pass, sec) {
    const esc = (s) => s.replace(/([\\;,:"])/g, '\\$1');
    return sec === 'nopass' ? `WIFI:T:nopass;S:${esc(ssid)};;` : `WIFI:T:WPA;S:${esc(ssid)};P:${esc(pass)};;`;
  }

  // ───────────────────────── 이벤트 연결 ─────────────────────────

  function bindUi() {
    $('#btn-share').addEventListener('click', startShareHost);
    $('#btn-monitor').addEventListener('click', () => startMonitorHost());

    $('#join-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = $('#join-link').value;
      if (!joinFromText(text)) return toast('Shareview 링크가 아니에요. 상대 기기의 "링크 복사"로 받은 주소를 붙여 넣어 주세요');
      $('#join-link').value = '';
    });
    for (const b of $$('.js-copy-link')) b.addEventListener('click', copyLink);
    for (const b of $$('.js-share-link')) b.addEventListener('click', shareLink);

    $('#btn-scan').addEventListener('click', startScan);
    $('#btn-scan-cancel').addEventListener('click', () => { stopScan(); showView('home'); });

    for (const b of $$('.js-leave')) b.addEventListener('click', () => endSession());
    for (const b of $$('.js-cancel')) b.addEventListener('click', () => showView('home'));
    $('#btn-send-stop').addEventListener('click', () => endSession('공유를 끝냈어요'));
    $('#btn-change').addEventListener('click', changeScreen);
    $('#btn-repick').addEventListener('click', changeScreen);
    $('#quality').addEventListener('change', (e) => {
      S.quality = e.target.value;
      setContentHint();
      for (const link of S.links.values()) applyQuality(link);
    });

    for (const sel of $$('.lan-select')) {
      sel.addEventListener('change', (e) => {
        S.lanIndex = Number(e.target.value) || 0;
        fillLanPickers();
        renderLanPanel();
        renderHostQr();
      });
    }

    $('#wifi-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const ssid = $('#wifi-ssid').value.trim();
      const sec = $('#wifi-sec').value;
      const pass = $('#wifi-pass').value;
      if (!ssid) return;
      if (sec !== 'nopass' && pass.length < 8) return toast('WPA 암호는 8자 이상이에요');
      $('#wifi-qr-wrap').hidden = false;
      drawQr($('#wifi-qr'), wifiQrText(ssid, pass, sec), 240);
    });

    // 모니터 화면: 탭하면 조작 버튼 표시
    $('#stage').addEventListener('click', (e) => {
      if (e.target.closest('button, .wait')) return;
      const hud = $('#hud');
      if (hud.hidden) showHud();
      else if ($('#hud-info').hidden) hud.hidden = true;
    });
    $('#btn-full').addEventListener('click', toggleFullscreen);
    $('#btn-fit').addEventListener('click', () => {
      const stage = $('#stage');
      stage.dataset.fit = stage.dataset.fit === 'cover' ? 'contain' : 'cover';
      showHud();
    });
    $('#btn-info').addEventListener('click', () => {
      const info = $('#hud-info');
      info.hidden = !info.hidden;
      renderHudInfo();
      showHud();
    });
    $('#btn-pip').addEventListener('click', () => { togglePip(); showHud(); });
    $('#tap-play').addEventListener('click', tapToPlay);
    $('#remote').addEventListener('playing', () => setTapPlay(false));
    $('#remote').addEventListener('webkitendfullscreen', playRemote); // 아이폰 동영상 전체 화면에서 나옴
    $('#btn-reconnect-qr').addEventListener('click', () => {
      // 모니터: 보내던 기기를 기다리지 않고 QR을 다시 띄운다(그 기기가 돌아오면 다시 이어진다)
      S.receivingFrom = null;
      $('#remote').srcObject = null;
      $('#hud').hidden = true;
      renderReconnect();
      showHostWaiting();
    });
    $('#btn-sound').addEventListener('click', () => {
      const v = $('#remote');
      v.muted = !v.muted;
      $('#btn-sound').textContent = v.muted ? '🔇' : '🔊';
      playRemote();
      showHud();
    });

    // 백그라운드에서 돌아왔을 때: 중계 다시 붙기 · 끊긴 연결 다시 잇기 · 화면 꺼짐 방지 다시 켜기
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') onWake(); });
    document.addEventListener('resume', onWake); // Chrome: 얼려 두었던 탭이 풀릴 때
    window.addEventListener('online', onWake);
    window.addEventListener('pagehide', () => {
      if (S.session) S.session.room.byeNow(); // 창을 닫으면 상대에게 바로 알린다
    });
    window.addEventListener('pageshow', (e) => {
      if (!e.persisted || !S.session) return;
      // 뒤로 가기 등으로 얼려 두었던 페이지가 되살아남 — 연결은 이미 끊겼으니 같은 자리로 새로 연다
      if (saveSeat()) location.reload();
      else endSession('연결이 종료되었어요');
    });
    // 화면 꺼짐 방지를 탭한 순간에 다시 시도(사용자 동작이 있어야 허락하는 브라우저)
    document.addEventListener('pointerdown', () => { if (S.session && !S.wakeLock) requestWakeLock(); }, { passive: true });
    window.addEventListener('hashchange', handleHash);
  }

  function handleHash() {
    const info = window.ShareviewRelay.parseLink(location.hash);
    if (!info) return;
    history.replaceState(null, '', location.pathname + location.search); // 새로 고침해도 다시 들어가지 않게
    if (S.session) endSession();
    startJoin(info);
  }

  async function copyLink() {
    const url = S.shareUrl;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      toast('링크를 복사했어요. 메신저로 보내 상대 기기에서 열어도 됩니다');
    } catch {
      window.prompt('아래 링크를 길게 눌러 복사하세요', url);
    }
  }

  async function shareLink() {
    const url = S.shareUrl;
    if (!url || !navigator.share) return;
    try {
      await navigator.share({ title: 'Shareview 화면 공유', text: 'Shareview로 화면을 연결해요', url });
    } catch { /* 취소 */ }
  }

  const readyText = () => (S.config && S.config.local ? '오프라인 모드' : '준비됨');

  // ───────────────────────── 시작 ─────────────────────────

  async function init() {
    bindUi();

    if (!CAN_SHARE) {
      $('#btn-share').disabled = true;
      const note = $('#share-note');
      note.hidden = false;
      note.textContent = IS_MOBILE
        ? '휴대폰 브라우저는 자기 화면을 캡처할 수 없어 "내 화면 보내기"는 앱 버전에서 지원할 예정이에요. 지금은 이 기기를 모니터로 쓰거나, PC 화면을 받아 볼 수 있어요.'
        : '이 주소(http)에서는 브라우저가 화면 캡처를 막아요. https 사이트 주소로 열거나, 오프라인 모드라면 서버를 켠 PC에서 http://localhost 로 열어 주세요.';
    }
    if (CAN_SHARE && IS_IOS) {
      const note = $('#share-note');
      note.hidden = false;
      note.textContent = IOS_SEND_NOTE;
    }
    $('#btn-scan').hidden = !CAN_SCAN;
    $('#scan-note').hidden = CAN_SCAN;

    window.ShareviewRelay.onTick(onTick);
    setNet('idle', '준비 중…');
    S.config = await loadConfig();
    setNet('ok', readyText());
    if (!S.config.local && !(window.crypto && crypto.subtle)) {
      // 공개 중계는 암호화가 필수 — http 주소에서는 crypto.subtle 이 없다
      $('#btn-share').disabled = true;
      $('#btn-monitor').disabled = true;
      setNet('error', 'https 필요');
      toast('이 주소에서는 안전한 연결을 만들 수 없어요. https 사이트 주소로 열어 주세요', 'error');
    }
    fillLanPickers();
    renderLanPanel();
    // 새 QR 링크로 열었으면 그 링크가 먼저, 아니면 이 탭에서 하던 연결로 돌아간다
    if (window.ShareviewRelay.parseLink(location.hash)) {
      clearSeat();
      handleHash();
    } else {
      resumeSeat();
    }
  }

  init();
})();
