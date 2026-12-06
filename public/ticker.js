/* Shareview — 1초 박자기 (Worker)
 *
 * 브라우저는 숨은 탭(최소화 · 다른 창 · 바탕화면)의 setInterval 을 크게 늦춘다(길면 1분에 한 번).
 * Worker 의 타이머는 그렇게 늦춰지지 않아서, 연결 상태 감시와 중계 연결 유지(ping)를 여기 박자에 맞춘다.
 */
'use strict';

let timer = 0;
self.onmessage = (e) => {
  clearInterval(timer);
  const ms = Number(e.data) || 0;
  if (ms > 0) timer = setInterval(() => self.postMessage(Date.now()), ms);
};
