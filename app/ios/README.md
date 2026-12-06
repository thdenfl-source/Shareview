# Shareview 아이폰 앱 — 아이폰 화면을 통째로 모니터로

아이폰 **화면 전체**를 Shareview 모니터(PC·태블릿·다른 휴대폰의 웹 페이지)로 보내는 앱입니다.
Safari로 보낼 때와 달리 **홈 화면이나 다른 앱으로 가도 계속 보내집니다.**
iOS의 '화면 기록(방송)' 기능을 쓰기 때문이에요. 받는 쪽은 지금처럼 **아무것도 설치하지 않고** 웹 페이지만 열면 됩니다.

| | Safari로 보내기 | 이 앱으로 보내기 |
|---|---|---|
| 다른 앱·홈 화면으로 가면 | 멈춤 (돌아와서 ▶ 다시 보내기) | **계속 보내짐** |
| 화면 잠금 | 멈춤 | 잠시 멈췄다가 풀면 이어짐 |
| 설치 | 없음 | Mac에서 직접 설치(아래) |

> 아직 App Store에는 없습니다. **Mac과 무료 Apple ID**만 있으면 내 아이폰에 직접 설치할 수 있어요.
> 무료 Apple ID로 설치한 앱은 **7일 동안** 쓸 수 있고, 그 뒤에는 Mac에 연결해 ▶ 버튼만 다시 누르면 됩니다.

---

## 1. 준비물

- **Mac** — App Store에서 최신 Xcode를 받을 수 있는 macOS
- **아이폰** — iOS 15 이상, Mac에 꽂을 **USB 케이블**
- **Apple ID** — 평소 쓰는 것 그대로 (유료 개발자 등록은 필요 없어요)

## 2. Xcode 설치 (처음 한 번)

1. Mac의 **App Store**에서 **Xcode**(무료)를 설치합니다. 용량이 커서 30분 이상 걸릴 수 있어요.
2. Xcode를 한 번 실행합니다. 추가 구성 요소 설치를 물으면 **Install**, 플랫폼을 고르라고 하면 **iOS**를 고릅니다.
3. Xcode 메뉴 → **Settings…(설정)** → **Accounts** → 왼쪽 아래 **+** → **Apple ID** → 로그인합니다.

## 3. 프로젝트 열기

1. 이 저장소 페이지(<https://github.com/thdenfl-source/Shareview>)에서 **Code → Download ZIP**을 눌러 내려받고 압축을 풉니다.
   (git을 쓰신다면 `git clone https://github.com/thdenfl-source/Shareview.git`)
2. Finder에서 **Shareview-main → app → ios** 폴더를 열고 **`open-in-xcode.command`** 를 더블클릭합니다.
   - "확인되지 않은 개발자" 경고가 뜨면 파일을 **우클릭 → 열기 → 열기**를 누르세요.
   - 검은 창(터미널)에 ✅ 표시가 나오고 Xcode가 열립니다. 처음에는 WebRTC 부품을 내려받느라 1~2분 걸려요.

<details>
<summary>더블클릭이 안 될 때 (터미널로 열기)</summary>

**터미널** 앱을 열고 아래를 붙여넣습니다. (내려받은 폴더 위치에 맞게 경로를 바꾸세요)

```bash
cd ~/Downloads/Shareview-main/app/ios
bash open-in-xcode.command
```
</details>

## 4. 내 아이폰에 설치 (처음 한 번)

1. **팀(서명) 고르기** — Xcode 왼쪽 맨 위 파란 **Shareview** 아이콘을 누르고, 가운데 **TARGETS**에서
   - **Shareview** → 위쪽 **Signing & Capabilities** 탭 → **Team**: `내 이름 (Personal Team)`
   - **Broadcast** → 똑같이 **Team**: `내 이름 (Personal Team)`

   두 곳 모두 골라야 해요. (Broadcast가 실제로 화면을 보내는 부분입니다)
2. **아이폰 연결** — USB로 Mac에 꽂고, 아이폰에 "이 컴퓨터를 신뢰하겠습니까?"가 뜨면 **신뢰**.
3. **개발자 모드 켜기**(iOS 16 이상) — 아이폰 **설정 → 개인정보 보호 및 보안 → 개발자 모드** → 켬 → 재시동 → 다시 켬 확인.
   (메뉴가 안 보이면 2번을 한 뒤 Xcode에서 한 번 ▶를 누르면 나타나요)
4. **실행** — Xcode 위쪽 가운데의 기기 목록에서 **내 아이폰**을 고르고 **▶** 버튼을 누릅니다.
5. 처음에는 아이폰에 "신뢰하지 않는 개발자"가 뜹니다. 아이폰 **설정 → 일반 → VPN 및 기기 관리** → 내 Apple ID → **신뢰**.
   그다음 Xcode에서 ▶를 한 번 더 누르면 아이폰에 **Shareview** 앱이 열립니다. 🎉

## 5. 쓰는 법

1. **받을 기기**(PC·태블릿·다른 휴대폰)에서 <https://thdenfl-source.github.io/Shareview/> 를 열고 **이 기기를 모니터로**를 누르면 QR이 나옵니다.
2. **아이폰 Shareview 앱**에서 **QR 찍기**로 그 QR을 찍습니다.
   - 아이폰 기본 카메라로 찍어 Safari가 열렸다면, 그 화면의 **📱 Shareview 앱으로 보내기**를 눌러도 됩니다.
   - QR을 찍기 어려우면 받을 기기에서 **🔗 링크 복사** → 메신저로 아이폰에 보내고 앱의 **링크 붙여넣기**.
3. **화면 보내기 시작** → 목록에 **Shareview**가 골라져 있는지 보고 **방송 시작**을 누릅니다.
4. 3초 뒤부터 아이폰 화면 전체가 받는 기기에 보입니다. 이제 **홈 화면이나 다른 앱으로 가도 계속 보내져요.**
5. **끝내기**: 화면 왼쪽 위의 빨간 표시(또는 제어 센터의 화면 기록 버튼)를 누르고 **중지**.

> **앱을 열지 않고 시작하기**: 제어 센터의 **화면 기록** 버튼을 길게 누르고 **Shareview**를 고른 뒤 **방송 시작**.
> 마지막으로 찍은 QR의 모니터로 보냅니다. (제어 센터에 화면 기록 버튼이 없으면 **설정 → 제어 센터**에서 추가하세요)

## 6. 알아 두세요

- **7일마다 다시 설치**: 무료 Apple ID로 설치한 앱은 7일 뒤 열리지 않아요. Mac에 연결하고 Xcode에서 **▶**만 다시 누르면 됩니다.
  (Apple 개발자 프로그램(연 $99)에 가입하면 1년 동안 쓸 수 있어요)
- **화면만 보냅니다.** 소리는 보내지 않아요.
- **알림도 함께 보여요.** 보내는 동안에는 **집중 모드(방해 금지)** 를 켜 두면 좋아요. 비밀번호 입력 칸처럼 iOS가 가리는 화면은 받는 쪽에도 가려져 보입니다.
- **같은 Wi-Fi(또는 핫스팟)** 에 있으면 기기끼리 바로 연결되어 빠르고 모바일 데이터를 거의 쓰지 않아요. 처음 실행할 때 "로컬 네트워크" 허용을 물으면 **허용**을 눌러 주세요.
- 화질은 긴 쪽 1280픽셀, 초당 30장까지이고 아이폰의 하드웨어 H.264로 보냅니다. (iOS가 방송 확장에 쓸 수 있는 메모리를 50MB로 묶어 두기 때문이에요)
- 연결이 잠깐 끊기면 저절로 다시 잇습니다. 받는 기기의 페이지가 다시 불러와져도(아이폰 Safari 모니터 등) 같은 QR이면 이어져요.

## 7. 문제 해결

| 이렇게 보이면 | 이렇게 해 보세요 |
|---|---|
| Xcode: **Failed to register bundle identifier** | 이미 다른 사람이 쓰는 이름이에요. `app/ios/Config.xcconfig`의 `SV_BUNDLE_ID` 끝에 숫자를 붙이고(예: `…shareview2`) `open-in-xcode.command`를 다시 실행 → 4장 1번부터 |
| Xcode: **Signing for "Broadcast" requires a development team** | 4장 1번에서 **Broadcast** 쪽 Team도 골라 주세요 |
| Xcode: App Groups 관련 서명 오류 | 4장 1번을 두 대상 모두 다시 해 보세요. 그래도 안 되면 무료 Apple ID에서 App Group을 만들 수 없는 경우라, 오류 문구를 알려 주시면 다른 방법을 찾아볼게요 |
| 앱에 **"설정이 덜 됐어요"** | App Group이 꺼져 있어요. Signing & Capabilities에서 두 대상 모두 **App Groups**에 `group.…shareview`가 체크되어 있는지 확인 |
| 방송을 시작하자마자 **"먼저 Shareview 앱에서 받을 기기의 QR을 찍어 주세요"** | 앱에서 QR을 먼저 찍어 주세요 |
| **"모니터를 찾지 못했어요"** | 받는 기기의 QR 화면이 아직 열려 있는지 확인. QR을 새로 띄웠다면 앱에서 다시 찍기 |
| **"모니터와 직접 연결하지 못했어요"** | 두 기기를 같은 Wi-Fi(또는 아이폰 핫스팟)에 연결하고, 아이폰 **설정 → Shareview → 로컬 네트워크**가 켜져 있는지 확인 |
| 아이폰에서 앱이 안 열림(일주일쯤 뒤) | 7일이 지났어요. Mac에 연결하고 Xcode에서 ▶ |

---

## 개발자용 메모

```
app/ios/
├─ project.yml              Xcode 프로젝트 설계도(XcodeGen) — Shareview.xcodeproj 는 만들어 쓰고 저장소에 넣지 않는다
├─ Config.xcconfig          번들 ID · App Group 이름
├─ open-in-xcode.command    XcodeGen 준비 → 프로젝트 만들기 → Xcode 열기
├─ Shareview/               앱(SwiftUI): QR 찍기 · 링크 붙여넣기 · 화면 기록 고르기 창 · 상태 표시
├─ Broadcast/               방송 확장(ReplayKit SampleHandler): 화면 프레임 → SenderSession
└─ ShareviewKit/            Swift 패키지
   ├─ ShareviewCore         QR 링크 · AES-GCM · MQTT(웹소켓) · 방 규칙 — 웹 public/relay.js 와 같은 말
   ├─ ShareviewRTC          SenderSession: WebRTC(stasel/WebRTC 158.0.0)로 보내기 · 다시 잇기 · 멈춘 화면 다시 보내기
   └─ SenderDemo            Mac 검사기: 같은 SenderSession 으로 가짜 아이폰 화면(1170×2532)을 웹 모니터에 보낸다
```

- **웹과 같은 연결 방식**: 링크 `#r=<방>&k=<열쇠>&h=r`, 중계 토픽 `shareview/v1/<방>`, 글은 `"e" + base64url(iv ‖ 암호문 ‖ 태그)`(AES-128-GCM),
  손님 규칙 hello → welcome, `sig`(offer/answer/candidate + `lid`), `rehello`/`back`/`bye`. 웹의 relay.js·app.js에서 규칙을 바꾸면 여기도 함께 바꿔야 합니다.
- 앱과 확장은 **App Group**(`SV_APP_GROUP`)의 UserDefaults로 방 정보·기기 번호·상태를 나눠 씁니다. 방 열쇠는 이 아이폰 안에만 두고 어디로도 보내지 않습니다.
- 방송이 잠시 멈추면 `{type:'paused', app:true}`를 보내 웹 모니터가 앱에 맞는 안내를 띄웁니다.
- **자동 검사**(GitHub Actions `아이폰 앱`, macOS): `swift test`(웹과 같은 암호·MQTT 값), `tests/ios-e2e.js`(검사기 → 헤드리스 Chromium 웹 모니터: 화면 수신·일시 멈춤·끊김 뒤 다시 잇기·모니터 다시 불러오기·끝내기), 서명 없는 iOS 빌드와 앱 묶음 확인.
- 실제 아이폰에서의 확인(ReplayKit 프레임·화면 회전·메모리 50MB·App Group 서명)은 자동 검사로 할 수 없어 직접 써 보며 확인합니다.
