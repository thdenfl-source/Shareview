/* Shareview 연결 통로 — 서버 없이 QR 하나로 잇는다
 *
 *  · 방 = 무작위 방 이름 + AES-GCM 열쇠(128비트). 둘 다 QR 주소의 # 뒤에만 있어 어떤 서버로도 가지 않는다.
 *  · 중계 = MQTT(웹소켓). 공개 중계 여러 곳에 동시에 붙고, 같은 글이 두 길로 오면 한 번만 받는다.
 *    오프라인 모드(server.js 로 연 페이지)에서는 그 PC 의 내장 중계 하나만 쓴다.
 *  · 같은 브라우저의 다른 창 = BroadcastChannel(인터넷 없이 곧바로).
 *  · 공개 중계로 가는 글은 모두 방 열쇠로 암호화한다 — 중계는 내용을 읽지 못한다.
 *  · 이 통로로는 WebRTC 연결 정보(SDP · ICE)와 짧은 알림만 오간다. 화면 영상은 WebRTC 로 기기끼리 직접 간다.
 *
 *  방 규칙(호스트 = QR 을 띄운 기기)
 *    손님 → hello(역할 · 이름)를 welcome 이 올 때까지 되풀이 → 호스트가 welcome 또는 full
 *    sig(o: 받는 기기) — WebRTC 신호 · bye — 떠남(호스트가 떠나면 방이 닫힌다)
 */
'use strict';

(() => {
  const PUBLIC_BROKERS = [
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt',
    'wss://test.mosquitto.org:8081',
  ];
  const TOPIC_PREFIX = 'shareview/v1/';

  // ───────────── 작은 도우미 ─────────────
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const b64u = (u8) => {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const randomId = (bytes) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));

  // ───────────── 링크(QR 내용) ─────────────
  const ROOM_RE = /^[A-Za-z0-9_-]{12,32}$/;
  const KEY_RE = /^[A-Za-z0-9_-]{22}$/;

  /** QR/링크 글에서 방 정보를 꺼낸다. 주소 전체든 # 뒤만이든 받는다. 아니면 null */
  function parseLink(text) {
    const s = String(text || '').trim();
    const i = s.indexOf('#');
    const frag = i >= 0 ? s.slice(i + 1) : s;
    const p = new URLSearchParams(frag);
    const room = p.get('r');
    const key = p.get('k');
    const h = p.get('h');
    if (!ROOM_RE.test(room || '') || !KEY_RE.test(key || '') || !/^[sr]$/.test(h || '')) return null;
    return { room, key, hostRole: h === 's' ? 'send' : 'recv' };
  }

  const linkFragment = (room, key, hostRole) => `r=${room}&k=${key}&h=${hostRole === 'send' ? 's' : 'r'}`;

  // ───────────── 암호(AES-GCM) ─────────────
  function makeSealer(keyB64, plain) {
    if (plain) {
      // 오프라인 모드: 내 PC 의 중계만 쓰고, http 로 연 휴대폰에는 crypto.subtle 이 없을 수 있다
      return { seal: async (obj) => `p${JSON.stringify(obj)}`, open: async (s) => (s[0] === 'p' ? JSON.parse(s.slice(1)) : null) };
    }
    if (!(window.crypto && crypto.subtle)) throw new Error('이 주소에서는 암호화를 쓸 수 없어요. https 주소로 열어 주세요');
    const keyP = crypto.subtle.importKey('raw', unb64u(keyB64), 'AES-GCM', false, ['encrypt', 'decrypt']);
    return {
      async seal(obj) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyP, enc.encode(JSON.stringify(obj))));
        const out = new Uint8Array(12 + ct.length);
        out.set(iv);
        out.set(ct, 12);
        return `e${b64u(out)}`;
      },
      async open(s) {
        if (s[0] !== 'e') return null; // 공개 중계에서는 암호화되지 않은 글을 받지 않는다
        const all = unb64u(s.slice(1));
        const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12) }, await keyP, all.subarray(12));
        return JSON.parse(dec.decode(pt));
      },
    };
  }

  // ───────────── MQTT 3.1.1 (QoS 0) 아주 작은 클라이언트 ─────────────
  const mq = {
    str(t) {
      const b = enc.encode(t);
      return [b.length >> 8, b.length & 255, ...b];
    },
    len(n) {
      const o = [];
      do {
        let d = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) d |= 128;
        o.push(d);
      } while (n > 0);
      return o;
    },
    pkt(type, body) {
      const head = [type, ...mq.len(body.length)];
      const out = new Uint8Array(head.length + body.length);
      out.set(head);
      out.set(body, head.length);
      return out;
    },
    connect: (id) => mq.pkt(0x10, [...mq.str('MQTT'), 4, 0x02, 0, 60, ...mq.str(id)]),
    subscribe: (topic) => mq.pkt(0x82, [0, 1, ...mq.str(topic), 0]),
    publish(topic, text) {
      const t = mq.str(topic);
      const p = enc.encode(text);
      const body = new Uint8Array(t.length + p.length);
      body.set(t);
      body.set(p, t.length);
      return mq.pkt(0x30, body);
    },
    /** 받은 바이트 → 패킷들. 남은 조각은 st.buf 에 둔다 */
    parse(st) {
      const out = [];
      const b = st.buf;
      let i = 0;
      while (i + 2 <= b.length) {
        let mul = 1;
        let n = 0;
        let j = i + 1;
        let d;
        do {
          if (j >= b.length) { st.buf = b.slice(i); return out; }
          d = b[j++];
          n += (d & 127) * mul;
          mul *= 128;
        } while (d & 128);
        if (j + n > b.length) break;
        const type = b[i] & 0xf0;
        const body = b.subarray(j, j + n);
        if (type === 0x30) {
          const tl = (body[0] << 8) | body[1];
          out.push({ type, topic: dec.decode(body.subarray(2, 2 + tl)), text: dec.decode(body.subarray(2 + tl)) });
        } else {
          out.push({ type });
        }
        i = j + n;
      }
      st.buf = b.slice(i);
      return out;
    },
  };

  function mqttLink(url, topic, onText, onState) {
    const L = { url, ready: false, closed: false, ws: null, ping: 0, timer: 0, fails: 0 };
    const open = () => {
      if (L.closed) return;
      let ws;
      try {
        ws = new WebSocket(url, ['mqtt']);
      } catch {
        retry();
        return;
      }
      L.ws = ws;
      ws.binaryType = 'arraybuffer';
      const st = { buf: new Uint8Array(0) };
      ws.onopen = () => ws.send(mq.connect(`sv${randomId(6)}`));
      ws.onmessage = (e) => {
        const nb = new Uint8Array(e.data);
        const m = new Uint8Array(st.buf.length + nb.length);
        m.set(st.buf);
        m.set(nb, st.buf.length);
        st.buf = m;
        for (const p of mq.parse(st)) {
          if (p.type === 0x20) ws.send(mq.subscribe(topic)); // CONNACK → 방 구독
          else if (p.type === 0x90) { // SUBACK → 이제 주고받을 수 있다
            L.ready = true;
            L.fails = 0;
            clearInterval(L.ping);
            L.ping = setInterval(() => { try { ws.send(new Uint8Array([0xc0, 0])); } catch { /* 닫히는 중 */ } }, 30_000);
            onState();
          } else if (p.type === 0x30 && p.topic === topic) onText(p.text);
        }
      };
      ws.onclose = () => {
        const was = L.ready;
        L.ready = false;
        clearInterval(L.ping);
        if (was) onState();
        retry();
      };
      ws.onerror = () => { try { ws.close(); } catch { /* 무시 */ } };
    };
    const retry = () => {
      if (L.closed) return;
      L.fails += 1;
      clearTimeout(L.timer);
      L.timer = setTimeout(open, Math.min(15_000, 500 * 2 ** Math.min(L.fails, 5)));
    };
    L.publish = (text) => {
      if (!L.ready) return false;
      try { L.ws.send(mq.publish(topic, text)); return true; } catch { return false; }
    };
    L.close = () => {
      L.closed = true;
      L.ready = false;
      clearTimeout(L.timer);
      clearInterval(L.ping);
      try { if (L.ws) L.ws.close(); } catch { /* 무시 */ }
    };
    open();
    return L;
  }

  // ───────────── 방 ─────────────

  /**
   * @param {object} o
   * @param {'send'|'recv'} o.role      내 역할
   * @param {boolean} o.isHost
   * @param {string} o.room / o.key    방 이름 · 열쇠
   * @param {'send'|'recv'} o.hostRole
   * @param {string[]} o.brokers        중계 주소들
   * @param {boolean} o.plain           오프라인 모드(암호화 생략 — 내 PC 중계만 쓸 때)
   * @param {number} o.maxGuests
   */
  function openRoom(o) {
    const sealer = makeSealer(o.key, o.plain);
    const topic = TOPIC_PREFIX + o.room;
    const R = {
      id: randomId(9),
      room: o.room,
      key: o.key,
      role: o.role,
      hostRole: o.hostRole,
      isHost: o.isHost,
      label: o.label,
      hostId: null,
      hostLabel: '',
      guests: new Map(), // 호스트: 손님 id → { label, role }
      onstate: () => {},
      closed: false,
    };
    // 앱이 listen() 하기 전에 온 글(손님이 들어오자마자 오는 offer 등)은 모아 두었다가 넘긴다
    const early = [];
    R.onmessage = (msg) => { if (early.length < 200) early.push(msg); };
    R.listen = (fn) => {
      R.onmessage = fn;
      for (const msg of early.splice(0)) fn(msg);
    };
    const seen = new Map();
    let outbox = Promise.resolve();
    let bc = null;
    let byeText = null;

    const deliver = (s) => {
      if (R.closed || typeof s !== 'string' || s.length > 200_000) return;
      sealer.open(s).then((m) => {
        if (!m || typeof m !== 'object' || R.closed) return;
        if (m.f === R.id) return; // 내 글이 되돌아온 것
        if (m.m) {
          if (seen.has(m.m)) return; // 다른 길로 이미 받음
          seen.set(m.m, 1);
          if (seen.size > 600) seen.delete(seen.keys().next().value);
        }
        if (m.o && m.o !== R.id) return; // 다른 기기에게 간 글
        handle(m);
      }).catch(() => { /* 열쇠가 다른 글 — 버린다 */ });
    };

    const links = o.brokers.map((url) => mqttLink(url, topic, deliver, () => R.onstate(R.status())));
    try {
      bc = new BroadcastChannel(`shareview-${o.room}`);
      bc.onmessage = (e) => deliver(e.data);
    } catch { bc = null; }

    /** 모든 길로 보낸다(순서를 지키려고 줄을 세운다) */
    R.send = (obj) => {
      if (R.closed) return outbox;
      const msg = { ...obj, f: R.id, m: randomId(8) };
      outbox = outbox.then(async () => {
        const s = await sealer.seal(msg);
        if (R.closed) return;
        if (bc) try { bc.postMessage(s); } catch { /* 무시 */ }
        for (const l of links) l.publish(s);
      }).catch(() => {});
      return outbox;
    };

    R.signal = (to, data) => R.send({ t: 'sig', o: to, data });
    R.status = () => ({ relays: links.filter((l) => l.ready).length, total: links.length });
    R.ready = () => links.some((l) => l.ready);

    // 창을 닫는 순간에는 암호화를 기다릴 수 없어 '떠남' 글을 미리 싸 둔다
    sealer.seal({ t: 'bye', f: R.id, m: randomId(8) }).then((s) => { byeText = s; }).catch(() => {});
    R.byeNow = () => {
      if (!byeText) return;
      if (bc) try { bc.postMessage(byeText); } catch { /* 무시 */ }
      for (const l of links) l.publish(byeText);
    };

    R.leave = () => {
      if (R.closed) return;
      R.byeNow();
      R.closed = true;
      setTimeout(() => {
        for (const l of links) l.close();
        if (bc) bc.close();
      }, 300); // 떠남 글이 나갈 틈
    };

    function handle(m) {
      if (R.isHost) {
        if (m.t === 'hello' && m.role !== R.hostRole) {
          if (R.guests.has(m.f)) {
            R.send({ t: 'welcome', o: m.f, label: R.label });
            return;
          }
          if (R.guests.size >= o.maxGuests) {
            R.send({ t: 'full', o: m.f });
            return;
          }
          const label = String(m.label || '기기').replace(/[\u0000-\u001f]/g, '').slice(0, 40);
          R.guests.set(m.f, { label, role: m.role });
          R.send({ t: 'welcome', o: m.f, label: R.label });
          R.onmessage({ type: 'peer-joined', peer: { peerId: m.f, role: m.role, isHost: false, label } });
        } else if (m.t === 'sig' && R.guests.has(m.f)) {
          R.onmessage({ type: 'signal', from: m.f, data: m.data || {} });
        } else if (m.t === 'bye' && R.guests.has(m.f)) {
          R.guests.delete(m.f);
          R.onmessage({ type: 'peer-left', peerId: m.f });
        }
      } else {
        if (m.t === 'welcome' && !R.hostId) {
          R.hostId = m.f;
          R.hostLabel = String(m.label || '').slice(0, 40);
          if (R._joined) R._joined();
        } else if (m.t === 'full' && !R.hostId) {
          if (R._full) R._full();
        } else if (m.t === 'sig' && m.f === R.hostId) {
          R.onmessage({ type: 'signal', from: m.f, data: m.data || {} });
        } else if (m.t === 'bye' && m.f === R.hostId) {
          R.onmessage({ type: 'room-closed' });
        }
      }
    }

    return R;
  }

  const waitReady = (R, ms) => new Promise((resolve) => {
    if (R.ready()) return resolve();
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (R.ready() || Date.now() - t0 > ms || R.closed) { clearInterval(iv); resolve(); }
    }, 100);
  });

  /** 호스트: 방을 만든다. 링크(# 뒤)를 돌려준다 */
  async function create({ role, label, brokers, plain, maxGuests }) {
    const room = randomId(12);
    const key = randomId(16);
    const R = openRoom({ role, isHost: true, room, key, hostRole: role, brokers, plain, label, maxGuests });
    R.fragment = linkFragment(room, key, role);
    await waitReady(R, 6000); // 중계가 늦어도 QR 은 띄운다(이어지면 상태 표시가 바뀐다)
    return R;
  }

  /** 손님: 링크로 들어간다. 호스트가 받아 주면(welcome) 돌려준다 */
  async function join(info, { label, brokers, plain, timeoutMs = 25_000 }) {
    const role = info.hostRole === 'send' ? 'recv' : 'send';
    const R = openRoom({ role, isHost: false, room: info.room, key: info.key, hostRole: info.hostRole, brokers, plain, label, maxGuests: 0 });
    try {
      await new Promise((resolve, reject) => {
        let tries = 0;
        const timer = setInterval(() => {
          if (R.ready() || tries > 0) {
            tries += 1;
            R.send({ t: 'hello', role, label });
          }
        }, 1500);
        const done = (err) => {
          clearInterval(timer);
          clearTimeout(limit);
          R._joined = null;
          R._full = null;
          if (err) reject(err);
          else resolve();
        };
        R._joined = () => done();
        R._full = () => done(new Error(info.hostRole === 'recv' ? '이 모니터는 이미 다른 화면을 받고 있어요' : '볼 수 있는 기기 수가 가득 찼어요'));
        const limit = setTimeout(() => done(new Error(
          R.ready() ? '상대 기기를 찾지 못했어요. QR을 띄운 화면이 아직 열려 있는지 확인해 주세요'
            : '중계 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요')), timeoutMs);
        waitReady(R, 8000).then(() => { if (R._joined) { tries += 1; R.send({ t: 'hello', role, label }); } });
      });
    } catch (e) {
      R.leave();
      throw e;
    }
    return R;
  }

  window.ShareviewRelay = { create, join, parseLink, PUBLIC_BROKERS };
})();
