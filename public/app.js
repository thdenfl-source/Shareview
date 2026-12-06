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
    timers: { stats: 0, hud: 0 },
    scan: null,
  };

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

  async function createSession(role) {
    const room = await window.ShareviewRelay.create({
      role,
      ...relayOpts(),
      maxGuests: role === 'send' ? S.config.maxReceivers : 1,
    });
    S.session = { room, peerId: room.id, role, hostRole: role, isHost: true };
    attachRoom(room);
    startStatsLoop();
  }

  async function joinSession(info) {
    const room = await window.ShareviewRelay.join(info, relayOpts());
    S.session = { room, peerId: room.id, role: room.role, hostRole: room.hostRole, isHost: false };
    S.labels.set(room.hostId, room.hostLabel || '기기');
    attachRoom(room);
    startStatsLoop();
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
    s.room.leave();
    for (const link of S.links.values()) closeLink(link);
    S.links.clear();
    S.labels.clear();
    stopStream();
    stopScan();
    Object.values(S.timers).forEach((t) => { clearTimeout(t); clearInterval(t); });
    S.receivingFrom = null;
    setPausedNotice(false);
    const remote = $('#remote');
    remote.srcObject = null;
    remote.muted = true;
    releaseWakeLock();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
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
      pending: [],
      restarts: 0,
      route: null,
      profile: null,
      stats: { lastBytes: 0, lastTs: 0, totalBytes: 0, kbps: 0, w: 0, h: 0, fps: 0, rtt: null },
    };
    S.links.set(remoteId, link);
    pc.onicecandidate = (e) => { if (e.candidate) signal(remoteId, { type: 'candidate', candidate: e.candidate.toJSON() }); };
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
    await signal(link.id, { type: 'description', description: link.pc.localDescription });
  }

  async function connectToReceiver(remoteId) {
    if (!S.stream) return;
    if (S.links.has(remoteId)) dropLink(remoteId);
    const link = createLink(remoteId);
    for (const track of S.stream.getTracks()) link.pc.addTrack(track, S.stream);
    renderViewers();
    await sendOffer(link);
    if (S.paused) signal(remoteId, { type: 'paused' });
  }

  async function flushCandidates(link) {
    for (const c of link.pending.splice(0)) {
      await link.pc.addIceCandidate(c).catch((e) => console.warn('candidate', e));
    }
  }

  async function onSignal(from, data) {
    const s = S.session;
    let link = S.links.get(from);
    // 수신 측은 offer 보다 candidate 가 먼저 도착해도 받을 수 있게 미리 연결 객체를 만든다
    if (!link && s.role === 'recv') link = createLink(from);
    if (!link) return;

    if (data.type === 'description') {
      const desc = data.description;
      if (desc.type === 'offer' && s.role === 'recv') {
        await link.pc.setRemoteDescription(desc);
        await flushCandidates(link);
        const answer = await link.pc.createAnswer();
        await link.pc.setLocalDescription(answer);
        await signal(from, { type: 'description', description: link.pc.localDescription });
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
      setPausedNotice(data.type === 'paused');
    }
  }

  /** 받는 쪽: 보내는 기기가 공유를 멈췄다는 안내 */
  function setPausedNotice(on) {
    $('#paused').hidden = !on;
  }

  /** 보내는 쪽: 모든 받는 기기에 멈춤/재개 알리기 */
  function broadcastShareState() {
    for (const link of S.links.values()) signal(link.id, { type: S.paused ? 'paused' : 'resumed' });
  }

  function onLinkState(link) {
    const st = linkState(link);
    if (st === 'connected') link.restarts = 0;
    if (st === 'failed' && S.session && S.session.role === 'send' && link.restarts < 3) {
      link.restarts += 1;
      sendOffer(link, true).catch((e) => console.warn('ice restart', e));
    }
    renderViewers();
    if (S.session && S.session.role === 'recv' && st === 'failed' && S.receivingFrom === link.id) {
      toast('연결이 불안정해요. 다시 연결하는 중…');
    }
  }

  function onRemoteTrack(link, e) {
    const video = $('#remote');
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (video.srcObject !== stream) video.srcObject = stream;
    video.play().catch(() => {});
    S.receivingFrom = link.id;
    $('#wait-host').hidden = true;
    $('#wait-guest').hidden = true;
    $('#btn-sound').hidden = stream.getAudioTracks().length === 0;
    stream.onaddtrack = () => { $('#btn-sound').hidden = stream.getAudioTracks().length === 0; };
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

  /** 연결이 오래 끊긴(또는 끝내 이어지지 않은) 상대는 떠난 것으로 본다 — 창을 닫으며 '떠남' 글을 못 보낸 경우 */
  function checkLinkHealth() {
    const now = Date.now();
    for (const link of [...S.links.values()]) {
      if (linkState(link) === 'connected') {
        link.badSince = 0;
        link.everConnected = true;
        continue;
      }
      if (!link.badSince) link.badSince = now;
      if (now - link.badSince > (link.everConnected ? 20_000 : 40_000)) peerGone(link);
    }
  }

  function peerGone(link) {
    const s = S.session;
    if (!s) return;
    const label = S.labels.get(link.id) || '상대 기기';
    if (!s.isHost) {
      endSession(link.everConnected ? '상대 기기와 연결이 끊겼어요'
        : '직접 연결을 만들지 못했어요. 두 기기를 같은 Wi-Fi에 연결해 보세요', 'error');
      return;
    }
    s.room.guests.delete(link.id); // 다시 들어올 수 있게
    if (!link.everConnected) toast(`'${label}' 기기와 직접 연결을 만들지 못했어요. 같은 Wi-Fi에서 다시 해 보세요`, 'error');
    onServerMessage({ type: 'peer-left', peerId: link.id });
  }

  function startStatsLoop() {
    clearInterval(S.timers.stats);
    S.timers.stats = setInterval(async () => {
      if (!S.session) return;
      checkLinkHealth();
      if (!S.session) return;
      for (const link of S.links.values()) {
        try { await pollStats(link); } catch { /* 연결 종료 중 */ }
      }
      renderViewers();
      renderHudInfo();
    }, 1000);
  }

  // ───────────────────────── 보내기(send) ─────────────────────────

  async function pickScreen() {
    const video = { frameRate: { ideal: 30, max: 30 }, width: { max: 3840 }, height: { max: 2160 } };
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
    if (vt) {
      vt.addEventListener('ended', () => {
        if (S.stream !== stream) return;
        $('#send-ended').hidden = false;
        S.paused = true;
        broadcastShareState();
      });
    }
  }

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
    const STATE_TEXT = { new: '준비', connecting: '연결 중', checking: '연결 중', connected: '연결됨', disconnected: '불안정', failed: '실패', closed: '끊김' };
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
    $('#send-title').textContent = '화면을 보내는 중';
    showView('send');
    renderHostQr();
    renderViewers();
  }

  async function joinAsSender(info, stream) {
    setStream(stream);
    $('#pick-title').textContent = '모니터에 연결하는 중…';
    $('#btn-pick').disabled = true;
    let r;
    try {
      r = await joinSession(info);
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
    $('#send-title').textContent = host ? `${host.label}에 보내는 중` : '화면을 보내는 중';
    showView('send');
    renderViewers();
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

  async function startMonitorHost() {
    try {
      await createSession('recv');
    } catch (e) {
      toast(e.message, 'error');
      return;
    }
    showHostWaiting();
    requestWakeLock();
  }

  async function joinAsReceiver(info) {
    showGuestWaiting('연결하는 중…');
    let r;
    try {
      r = await joinSession(info);
    } catch (e) {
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

  async function toggleFullscreen() {
    const stage = $('#stage');
    const video = $('#remote');
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (stage.requestFullscreen) {
        await stage.requestFullscreen({ navigationUI: 'hide' });
        const w = video.videoWidth;
        const h = video.videoHeight;
        if (w && h && screen.orientation && screen.orientation.lock) {
          screen.orientation.lock(w >= h ? 'landscape' : 'portrait').catch(() => {});
        }
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen(); // iPhone Safari
      }
    } catch { /* 지원 안 함 */ }
  }

  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator && !S.wakeLock) {
        S.wakeLock = await navigator.wakeLock.request('screen');
        S.wakeLock.addEventListener('release', () => { S.wakeLock = null; });
      }
    } catch { /* https 가 아니거나 미지원 */ }
  }

  function releaseWakeLock() {
    if (S.wakeLock) S.wakeLock.release().catch(() => {});
    S.wakeLock = null;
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

  async function startJoin(info) {
    if (info.hostRole === 'send') {
      await joinAsReceiver(info);
      return;
    }
    // 상대가 모니터 → 내가 화면을 보내야 함
    if (!CAN_SHARE) {
      toast(IS_MOBILE
        ? '휴대폰 브라우저는 화면 보내기를 지원하지 않아요. PC에서 연결하거나 앱 버전을 이용해 주세요'
        : '이 주소에서는 화면 캡처가 막혀 있어요. localhost 나 https 주소로 열어 주세요', 'error');
      showView('home');
      return;
    }
    $('#pick-title').textContent = '모니터가 기다리고 있어요';
    showView('pick');
    $('#btn-pick').onclick = async () => {
      const stream = await pickScreen(); // 버튼 클릭(사용자 동작) 안에서 바로 호출해야 함
      if (stream) await joinAsSender(info, stream);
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
    $('#btn-monitor').addEventListener('click', startMonitorHost);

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
    $('#btn-sound').addEventListener('click', () => {
      const v = $('#remote');
      v.muted = !v.muted;
      $('#btn-sound').textContent = v.muted ? '🔇' : '🔊';
      v.play().catch(() => {});
      showHud();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && S.session && S.session.role === 'recv') requestWakeLock();
    });
    window.addEventListener('pagehide', () => {
      if (S.session) S.session.room.byeNow(); // 창을 닫으면 상대에게 바로 알린다
    });
    window.addEventListener('pageshow', (e) => {
      if (e.persisted && S.session) endSession('연결이 종료되었어요');
    });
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
    $('#btn-scan').hidden = !CAN_SCAN;
    $('#scan-note').hidden = CAN_SCAN;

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
    handleHash();
  }

  init();
})();
