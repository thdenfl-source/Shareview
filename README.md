# Shareview — QR 화면 공유 · 보조 모니터 (웹 프로토타입 v0.1)

QR 코드 한 번으로 기기끼리 화면을 공유하거나, 휴대폰·태블릿을 PC의 보조 모니터로 쓰는 앱의 **첫 번째 프로토타입**입니다.
앱을 설치하지 않아도 브라우저만으로 동작하고, 나중에 만들 Android/iOS 앱도 같은 연결 방식을 그대로 씁니다.

| PC에서 화면 보내기 | 휴대폰이 QR 띄우기(모니터 모드) | 휴대폰에서 받기 |
|---|---|---|
| ![](docs/screenshots/02-pc-sending.png) | ![](docs/screenshots/05-phone-monitor-qr.png) | ![](docs/screenshots/03-phone-receiving.png) |

---

## 1. 무엇을 할 수 있나요

| 기능 | 지금(웹 프로토타입) | 비고 |
|---|---|---|
| PC 화면 → 휴대폰/태블릿/다른 PC | ✅ | 최대 8대 동시 시청 |
| 휴대폰이 QR을 띄우고 **모니터**가 됨 → PC가 찍거나 코드 입력 후 화면 전송 | ✅ | PC 웹캠 스캔 또는 6자리 코드 |
| **진짜 확장 모니터**(PC 바탕화면이 휴대폰까지 늘어남) | ✅ (조건부) | PC에 가상 모니터를 하나 만들면 됨 → [4장](#4-진짜-확장-모니터로-쓰기) |
| 같은 Wi-Fi·핫스팟에서 **모바일 데이터 없이** 연결 | ✅ | 화면에 `로컬 직접` 표시 |
| 인터넷으로 원격 연결 | ✅ | 서버를 인터넷에 공개해야 함 → [5장](#5-인터넷-원격-연결) |
| 휴대폰 화면 → 다른 기기 | ⏳ 앱 버전 | 휴대폰 **브라우저**는 자기 화면을 캡처할 수 없음 → [8장](#8-다음-단계-android--ios-앱) |
| Wi-Fi 정보까지 담은 QR(찍으면 자동으로 Wi-Fi 연결) | 🔶 일부 | 지금은 "Wi-Fi QR"과 "연결 QR"을 따로 보여줌. 앱 버전에서 QR 하나로 합칠 예정 |

---

## 2. 실행 방법 (PC 한 대에서 5분)

1. **Node.js 설치**: <https://nodejs.org> 에서 **LTS** 버전을 받아 설치합니다. (한 번만 하면 됩니다)
2. 이 저장소 페이지에서 **Code → Download ZIP**을 눌러 내려받고 압축을 풉니다.
   (git을 쓰신다면 `git clone https://github.com/thdenfl-source/Shareview.git`)
3. 실행
   - **Windows**: `start-windows.bat` 더블클릭
   - **Mac**: `start-mac.command` 더블클릭. 처음에 "확인되지 않은 개발자" 경고가 뜨면 우클릭 → 열기를 누르세요.
   - 직접 실행: 터미널에서 `node server.js`
4. 브라우저가 `http://localhost:8080` 으로 열립니다. 검은 창(서버)은 쓰는 동안 **닫지 마세요**.
5. Windows 방화벽이 "Node.js 허용?"을 물으면 **개인 네트워크 허용**을 눌러야 휴대폰이 접속할 수 있습니다.

> 서버 창에 휴대폰용 주소(`http://192.168.x.x:8080`)와 QR이 함께 나옵니다.

---

## 3. 사용법

### A. PC 화면을 휴대폰으로 보기 (보조 화면/미러링)
1. PC: **내 화면 보내기** → 보낼 화면(전체 화면·창·탭) 선택
2. 휴대폰: 기본 **카메라 앱으로 PC 화면의 QR**을 찍으면 끝입니다. 또는 Shareview 페이지에서 6자리 코드를 입력하세요.
3. 휴대폰 화면을 한 번 탭하면 조작 버튼이 나옵니다: 전체 화면, 화면 맞춤, 연결 정보, 소리, 종료.

### B. 휴대폰이 QR을 만들어 모니터가 되기
1. 휴대폰에서 Shareview 페이지를 엽니다. PC 서버 창의 QR을 찍거나, PC 첫 화면의 **📱 휴대폰에서 이 페이지 열기**를 이용하세요.
2. 휴대폰: **이 기기를 모니터로** → 큰 QR과 코드가 뜹니다.
3. PC(`localhost` 주소): **코드 입력**, 또는 **📷 카메라로 QR 스캔**(웹캠) → **공유할 화면 선택**
4. 보내던 PC가 나가면 휴대폰은 다시 QR 대기 상태로 돌아갑니다.

### C. 여러 기기에 동시에 보여주기
- A 방식에서 여러 기기가 같은 QR이나 코드로 들어오면 됩니다. 브리핑할 때 태블릿 여러 대에 같은 화면을 띄우는 식으로 쓸 수 있어요. 최대 8대이고, `MAX_RECEIVERS`로 바꿀 수 있습니다.

### 화질 설정 (보내는 쪽)
| 설정 | 언제 |
|---|---|
| **자동**(기본) | 같은 네트워크로 확인되면 선명하게(최대 6 Mbps·30fps), 인터넷 경유면 아껴서(1.5 Mbps·15fps) |
| 선명하게 | 문서·지도·차트처럼 글씨가 중요한 화면 |
| 부드럽게 | 동영상, 움직임이 많은 화면 |
| 데이터 절약 | 모바일 데이터로 연결될 때 (0.5 Mbps, 해상도 절반) |

---

## 4. 진짜 확장 모니터로 쓰기

브라우저는 "이미 있는 화면"만 보낼 수 있습니다. 그래서 **PC에 가상의 두 번째 모니터를 하나 만들고, 그 모니터를 공유**하면 휴대폰이 확장 모니터가 됩니다.

1. 가상 모니터 만들기 (택1)
   - **HDMI 더미 플러그**: 몇천 원짜리 부품입니다. PC HDMI 단자에 꽂으면 모니터가 연결된 것으로 인식돼요. Windows와 Mac 모두 가장 확실한 방법입니다.
   - Windows 소프트웨어: 오픈소스 **Virtual Display Driver**(IddCx 기반) 같은 가상 디스플레이 드라이버
   - Mac 소프트웨어: 가상 화면을 만들어 주는 디스플레이 관리 앱(예: BetterDisplay)
2. Windows `디스플레이 설정` 또는 Mac `디스플레이`에서 **"디스플레이 확장"**을 선택하고, 해상도는 휴대폰 비율(예: 2400×1080)에 가깝게 맞춥니다.
3. Shareview → **내 화면 보내기** → **가상 모니터**를 선택합니다.
4. 이제 창을 그 모니터 쪽으로 끌어다 놓으면 휴대폰에 나타납니다.

> 참고: 같은 원리로 동작하는 오픈소스 프로젝트로 *Deskreen*이 있어요. 설계를 비교해 볼 때 참고하기 좋습니다.

---

## 5. 인터넷 원격 연결

서버(`server.js`)를 인터넷에서 접속할 수 있게 하면, 휴대폰이 LTE/5G로 어디에 있든 연결됩니다.

**가장 쉬운 방법 — Cloudflare 임시 터널 (무료, 가입 불필요)**
```bash
node server.js                                  # 1) 서버 켜기
cloudflared tunnel --url http://localhost:8080  # 2) 다른 창에서 실행 → https://xxxx.trycloudflare.com 주소가 나옴
```
- PC와 휴대폰 모두 그 **https 주소**로 접속합니다. https라서 PC는 그대로 화면 보내기가 됩니다.
- 이 경우 서버가 주고받는 것은 연결 정보(몇 KB)뿐입니다. 영상은 가능한 한 기기끼리 직접(P2P) 흐릅니다.

**P2P가 막힐 때 — TURN 중계 서버**
통신사 망끼리는 NAT 때문에 직접 연결이 실패할 수 있습니다. 이때는 영상을 중계해 줄 TURN 서버가 필요합니다. 방법은 둘 중 하나예요.
- 직접 운영: coturn
- 유료 서비스 이용

```bash
TURN_URL=turn:turn.example.com:3478 TURN_USERNAME=user TURN_CREDENTIAL=pass node server.js
```
(중계를 거치면 화면에 `중계 서버`라고 표시되고, 양쪽 모두 데이터를 씁니다.)

> 실제 서비스로 운영할 때는 TURN 비밀번호를 고정값으로 두지 말고, 시간 제한이 있는 임시 자격증명(TURN REST API 방식)으로 바꾸세요.

---

## 6. 모바일 데이터 없이 연결하기

WebRTC는 연결할 때 **가장 가까운 길**을 자동으로 고릅니다. 두 기기가 같은 네트워크에 있으면 영상이 인터넷으로 나가지 않아요.

| 구성 | 영상이 지나가는 길 | 모바일 데이터 |
|---|---|---|
| 같은 공유기 Wi-Fi | 공유기 내부 | 안 씀 |
| **PC가 핫스팟**, 휴대폰이 접속 | PC ↔ 휴대폰 | 안 씀. 휴대폰 인터넷은 PC 회선을 씀 |
| **휴대폰이 핫스팟**, PC가 접속 | 휴대폰 ↔ PC | 화면 영상은 안 씀. 단, 그동안 PC의 **다른 인터넷 사용**(업데이트 등)은 휴대폰 데이터를 씀 |
| 인터넷 원격 | 인터넷 | 씀 |

- 연결 후 화면의 배지로 확인할 수 있습니다: `로컬 직접`(초록) = 데이터 사용 안 함 / `인터넷 P2P`(노랑) / `중계 서버`(빨강)
- **완전 로컬 모드**: `start-local-windows.bat`을 실행하거나 `node server.js --local`로 켜면, 인터넷 쪽 경로를 아예 찾지 않고 같은 네트워크 안에서만 연결합니다. 외부와 통신하지 않아요.
- 첫 화면의 **📶 Wi-Fi 연결 QR 만들기**에 핫스팟 이름과 암호를 넣으면 Wi-Fi 접속용 QR이 만들어집니다. 상대 기기는 카메라로 찍기만 하면 그 Wi-Fi에 붙어요. 순서는 ① Wi-Fi QR → ② 연결 QR입니다.

> 말씀하신 구조, 즉 *"두 기기는 Wi-Fi로 직접 잇고, 원래 인터넷은 각자 모바일 데이터로 계속 쓰기"*는 [8장](#8-다음-단계-android--ios-앱)의 Android 앱에서 **LocalOnlyHotspot**(인터넷 공유 없는 전용 Wi-Fi)으로 가장 깔끔하게 구현됩니다.

---

## 7. 동작 구조

```
 ┌──────────── 보내는 기기 ────────────┐                     ┌──────────── 받는 기기 ────────────┐
 │ 화면 캡처 (getDisplayMedia)         │                     │  <video> 로 재생                    │
 │   → WebRTC 인코딩(VP8/VP9/H.264)    │ ══ 영상(P2P, 암호화) ══▶ │  (브라우저면 무엇이든)               │
 └──────────────┬──────────────────────┘                     └──────────────┬──────────────────────┘
                │   연결 정보(SDP·ICE, 수 KB)                               │
                └────────────▶  server.js (시그널링·정적 파일)  ◀────────────┘
                                 · 방 만들기 → QR(1회용 비밀값) + 6자리 코드
                                 · 영상은 서버를 거치지 않음
```

- **QR 내용**: `http://<서버주소>/#j=<1회용 비밀값>`. 비밀값은 `#` 뒤에 있어 서버 로그나 리퍼러에 남지 않습니다.
- **6자리 코드**: 10분마다 자동으로 바뀌고, 같은 IP에서 5분에 30회까지만 시도할 수 있습니다.
- **암호화**: WebRTC 영상은 항상 DTLS-SRTP로 암호화됩니다.
- **서버**: 외부 라이브러리 없는 Node.js 파일 하나입니다(`server.js`). 방 정보는 메모리에만 있어서 서버를 끄면 모두 사라집니다.

### 파일 구성
```
Shareview/
├─ server.js              시그널링 + 정적 파일 서버 (의존성 없음)
├─ CLAUDE.md              Claude 작업 규칙 (PR → 테스트 → 머지 → 알림)
├─ start-windows.bat      Windows 실행
├─ start-local-windows.bat Windows 실행 (완전 로컬 모드: 외부 통신 없음)
├─ start-mac.command      Mac 실행
├─ tests/e2e.js          두 기기 연결 자동 테스트 (Playwright)
├─ public/
│  ├─ index.html, style.css
│  ├─ app.js              QR 생성/스캔, WebRTC 연결, 연결 경로 판별, 화질 제어
│  ├─ manifest.webmanifest, icon.svg
│  └─ vendor/             qrcode-generator(MIT), jsQR(Apache-2.0)
└─ docs/screenshots/
```

---

## 8. 다음 단계: Android / iOS 앱

웹으로 확인한 연결 방식(시그널링 서버, QR, WebRTC)은 그대로 두고, **휴대폰에서 화면을 보내는 부분**과 **데이터 없는 Wi-Fi 직접 연결**을 앱으로 추가하는 순서를 권합니다.

| 항목 | Android (Kotlin) | iPhone (Swift) |
|---|---|---|
| 내 화면 캡처 | `MediaProjection` + 포그라운드 서비스(`mediaProjection` 타입) | **ReplayKit Broadcast Upload Extension** (시스템 전체 화면, 메모리 50MB 제한) |
| 영상 전송 | WebRTC (libwebrtc) — 받는 쪽은 지금 웹페이지 그대로 | WebRTC (libwebrtc) |
| 데이터 없는 직접 연결 | `WifiManager.startLocalOnlyHotspot()` → 인터넷 공유 없는 전용 Wi-Fi 생성 → **SSID·암호·접속정보를 QR 하나에** | 앱이 핫스팟을 만들 수는 없음. 대신 `NEHotspotConfiguration`으로 Android가 만든 Wi-Fi에 **자동 접속** |
| 같은 OS끼리 직접 연결 | Wi-Fi Direct (Android↔Android) | MultipeerConnectivity / AWDL (Apple↔Apple) |
| 폰 안에 서버 내장 | 앱 안에서 작은 서버를 돌리면 PC 서버 없이 폰끼리 연결 가능 | 같음 |
| 폰 쪽 "확장 화면" | `VirtualDisplay` / `Presentation`으로 **앱 자신의** 화면(지도·문서 등)을 다른 기기에 띄우기 가능. 다른 앱은 제한 | 불가 |

- **Android ↔ iPhone 사이에는 Wi-Fi Direct가 호환되지 않습니다.** 그래서 두 OS를 섞어 쓸 때는 "Android가 전용 핫스팟을 만들고, 상대는 QR로 접속"하는 방식이 가장 현실적이에요.
- 한 코드로 두 플랫폼을 함께 만들고 싶다면 **Flutter + flutter_webrtc**를 추천합니다. Android(MediaProjection)와 iOS(Broadcast Extension) 화면 공유를 모두 지원해요. 빌드하려면 Android Studio가, iPhone용으로는 **Mac + Xcode**가 필요합니다. App Store나 TestFlight로 배포하려면 Apple 개발자 등록(연 $99)도 필요해요.
- PC용 진짜 확장 모니터 앱(가상 디스플레이 드라이버 내장)이나 **휴대폰 터치 → PC 마우스 입력**(WebRTC DataChannel)은 그다음 단계로 좋습니다.

---

## 9. 알려진 한계와 확인할 점

- **검증 범위**: 헤드리스 Chromium 브라우저 두 개로 PC→휴대폰, 휴대폰(모니터)←PC, 코드 접속, 여러 대 동시 시청, 화면 바꾸기, 완전 로컬 모드까지 자동 시험을 통과했습니다. 시험할 때 화면 캡처는 테스트용 가짜 화면으로 대신했어요. **실제 휴대폰(특히 iPhone Safari)과 실제 핫스팟 환경에서는 아직 확인하지 못했습니다.** 처음 써 보실 때 이 부분을 같이 봐 주세요.
- PC에서 화면을 보내려면 `localhost` 또는 `https` 주소로 열어야 합니다. 같은 Wi-Fi의 **다른 PC가 http 주소로 보내기**를 하려면 https가 필요해요. `certs/key.pem`, `certs/cert.pem`을 넣으면 자동으로 https로 켜집니다.
- 화면 꺼짐 방지(Wake Lock)는 https에서만 동작합니다. http로 접속한 휴대폰은 화면 자동 꺼짐 시간을 늘려 두세요.
- iPhone Safari는 페이지 안 전체 화면이 제한되어, 전체 화면 버튼을 누르면 기본 동영상 플레이어로 열립니다.
- 소리 공유는 Chrome/Edge에서만 됩니다(탭 소리, Windows는 시스템 소리 포함).
- **업무 기기**에서 쓰실 때는 기관의 정보보안 규정(외부망 연결, 화면 정보 반출)을 먼저 확인해 주세요. 완전 로컬 모드 + PC 핫스팟 구성이면 외부와 통신하지 않습니다.

## 10. 자동 테스트

코드를 GitHub에 올릴 때마다 **Actions** 탭에서 두 기기 연결 테스트가 자동으로 돌아갑니다(기본 모드와 완전 로컬 모드). 헤드리스 Chromium으로 PC와 휴대폰을 따로 띄우고, 화면 캡처는 가짜 화면으로 대신합니다.

직접 돌려 보려면:
```bash
npm install --no-save playwright && npx playwright install chromium
npm test                       # 또는 node tests/e2e.js --local
```

## 라이선스
- 앱 코드: MIT (`LICENSE`)
- `public/vendor/qrcode.js`: Kazuhiko Arase, MIT
- `public/vendor/jsQR.js`: cozmo, Apache-2.0 (`public/vendor/*.LICENSE.txt` 참고)
- "QR Code"는 DENSO WAVE의 등록상표입니다.
