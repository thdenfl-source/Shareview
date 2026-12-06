# Shareview — Claude 작업 규칙

QR로 기기끼리 화면을 공유하고 휴대폰·태블릿을 보조 모니터로 쓰는 앱입니다. 웹(WebRTC)이 중심이고, 아이폰 화면 전체를 보내는 **아이폰 앱(`app/ios/`, Swift)** 이 있습니다. 다음 단계는 Android 앱입니다.
**서버 없이** GitHub Pages(`https://thdenfl-source.github.io/Shareview/` → `public/`)에서 동작합니다. 연결 정보는 암호화되어 공개 MQTT 중계로 오가고, `server.js`는 인터넷이 없는 곳에서 쓰는 '오프라인 모드'입니다.
전체 설명은 `README.md`를 보세요.

## 작업 흐름 (반드시 지킬 것)

저장소 주인이 **PR 생성부터 머지까지** 맡겼습니다. 코드를 수정할 때마다 아래 순서를 따르세요.

1. **`main`에 직접 커밋·푸시하지 않습니다.** 최신 `main`에서 `claude/<주제>` 브랜치를 만들어 작업합니다.
2. **로컬 테스트:** 세 모드 모두 통과해야 합니다.
   ```bash
   node tests/e2e.js --static   # 정적 사이트(GitHub Pages) 모드
   node tests/e2e.js            # 오프라인 모드(server.js)
   node tests/e2e.js --local    # 오프라인 + 완전 로컬 모드
   ```
   화면이 바뀌는 수정이면 `--shots <폴더>`로 스크린샷을 찍어 눈으로 확인합니다. `docs/screenshots`를 갱신할 때는 `node tests/e2e.js --shots docs/screenshots`를 씁니다.
   아이폰 앱(`app/ios/`)은 이 컨테이너에서 빌드할 수 없습니다(Swift·Xcode 없음). GitHub Actions의 **아이폰 앱** 검사(macOS: `swift test`, `tests/ios-e2e.js`, 서명 없는 iOS 빌드)로 확인합니다. 실패하면 `gh api repos/thdenfl-source/Shareview/actions/jobs/<job-id>/logs`로 기록을 읽습니다.
3. **커밋 메시지는 한국어로** 씁니다. 한 커밋에는 하나의 주제만 담습니다.
4. **브랜치 푸시 후 PR 생성:** 이 세션 환경에서는 `gh pr create`(GraphQL)가 막혀 있으니 REST API를 씁니다.
   ```bash
   gh api repos/thdenfl-source/Shareview/pulls \
     -f title='<제목>' -f head='claude/<주제>' -f base='main' -F body=@<본문파일>
   ```
   PR 본문은 한국어로, `## 무엇을 고쳤나요` / `## 변경 내용` / `## 테스트` 순서로 씁니다.
5. **GitHub Actions 통과 확인:** e2e 검사(웹·아이폰 앱이 바뀌었으면 `ios`도)가 모두 `success`여야 합니다. 실패하면 고쳐서 다시 푸시하고, **통과 전에는 머지하지 않습니다.**
   ```bash
   gh api repos/thdenfl-source/Shareview/commits/<head-sha>/check-runs \
     --jq '.check_runs[] | {name, status, conclusion}'
   ```
6. **머지:** 테스트를 통과한 PR은 따로 묻지 않고 **스쿼시 머지**합니다.
   ```bash
   gh api -X PUT repos/thdenfl-source/Shareview/pulls/<번호>/merge \
     -f merge_method=squash -f sha=<head-sha> -f commit_title='<제목> (#<번호>)' -F commit_message=@<메시지파일>
   ```
7. **머지가 끝나면 알림을 보냅니다:** `PushNotification`으로 한 줄(200자 이내) 알립니다. PR 번호, 무엇이 바뀌었는지, 테스트 결과를 담습니다.
8. **로컬 `main` 동기화:**
   ```bash
   git fetch --depth=5 origin +refs/heads/main:refs/remotes/origin/main && git checkout main && git reset --hard origin/main
   ```

**먼저 물어볼 것:** 되돌리기 어렵거나 저장소 바깥에 영향을 주는 일은 머지 전에 저장소 주인에게 확인합니다. 예를 들면 저장소 설정·공개 범위 변경, 파일 대량 삭제, 비밀값이 들어갈 수 있는 변경, 외부 서비스 배포입니다.

## 환경 메모

- 원격 브랜치 삭제(`git push --delete`, REST)는 세션 프록시에서 막혀 있습니다. 머지한 브랜치는 남겨 두고, 저장소 설정 "Automatically delete head branches"를 권하세요.
- GitHub Pages는 *Deploy from a branch · `main` · `/ (root)`* 로 배포합니다. 루트 `index.html`이 `public/`으로 보내고, `.nojekyll`을 둡니다. Pages 설정을 바꾸는 일은 저장소 주인에게 먼저 묻습니다.
- 이 세션 컨테이너에서는 Pages 주소와 공개 MQTT 중계(HiveMQ·EMQX·Mosquitto)에 접속할 수 없습니다. 그래서 `--static` 검사는 `server.js`의 `/mqtt`를 공개 중계 대신 씁니다(`window.SHAREVIEW_BROKERS`). 실제 중계·Pages에서 확인하지 못한 점은 사용자에게 그대로 알립니다.
- 컨테이너의 `https_proxy`가 브라우저의 `ws://` 연결을 403으로 막습니다. 검사는 브라우저에 프록시 환경 변수를 넘기지 않습니다(`tests/e2e.js`의 `chromium.launch({ env })`).
- Playwright는 세션에 미리 설치되어 있으면 그대로 씁니다(`require('playwright')`). CI에서는 `npm install --no-save playwright`로 설치합니다.

## 코드 원칙

- `server.js`는 **외부 의존성 없이** 유지합니다. Node.js 18 이상만 있으면 `node server.js`로 실행되어야 합니다. `/mqtt`(WebSocket 위 MQTT 3.1.1, QoS 0)도 직접 구현한 것입니다.
- 연결 정보(시그널링)는 `public/relay.js`만 다룹니다.
  - 공개 중계로 보내는 글은 **반드시 AES-GCM으로 암호화**합니다(열쇠는 QR 링크의 `#` 뒤에만 있습니다).
  - 평문(`plain`)은 오프라인 모드, 즉 `/api/config`가 `local: true`일 때만 씁니다.
  - 열쇠는 어떤 서버로도 보내거나 로그에 남기지 않습니다. (방 이름은 중계 토픽 `shareview/v1/<방>`으로 쓰입니다.)
- 주기적으로 도는 일(연결 감시, 중계 ping)은 `setInterval` 대신 `ShareviewRelay.onTick`(Worker `ticker.js`의 1초 박자)을 씁니다. 숨은 탭(최소화·바탕화면)에서도 늦어지지 않게 하려는 것입니다.
- 연결이 끊기면 **세션을 끝내지 말고 다시 잇습니다.**
  - 손님이 `rehello`를 보내면, 보내는 쪽이 `connectToReceiver`로 연결을 새로 만듭니다(새 `lid`).
  - 포기하는 시간은 `TIMING`에 모아 두었습니다. 검사에서는 `window.SHAREVIEW_TIMING`으로 줄입니다.
  - 페이지가 다시 불러와져도(아이폰 Safari) 같은 자리로 돌아오도록 손님·모니터의 방 정보와 기기 번호를 **그 탭의 `sessionStorage`에만** 둡니다(`saveSeat`/`takeSeat`). 열쇠를 다른 저장소(localStorage·쿠키)나 서버로 옮기지 않습니다.
- 아이폰 Safari를 늘 염두에 둡니다: 요소 전체 화면 없음(동영상만), 저전력 모드에서 자동 재생 막힘(`playRemote` → '탭해서 화면 보기'), 실시간 영상 작은 창 불안정.
  - 아이폰 Safari도 화면 보내기(getDisplayMedia)가 되지만 **Shareview 화면이 떠 있는 동안만**입니다(다른 앱으로 가면 캡처가 끝남). 아이폰 보내는 쪽에 "다른 앱으로 가도 계속 보내져요" 같은 안내를 띄우지 않습니다(`IOS_SEND_NOTE`).
- **아이폰 앱(`app/ios/`)은 웹과 같은 말을 합니다.** 링크·암호·MQTT·방 규칙(hello/welcome/sig/rehello/back/bye, `lid`)은 `app/ios/ShareviewKit/Sources/ShareviewCore`(+ `ShareviewRTC/SenderSession.swift`)에 똑같이 옮겨 두었습니다. `relay.js`나 `app.js`의 신호 규칙을 바꾸면 Swift 쪽도 함께 바꾸고 `tests/ios-e2e.js`로 확인합니다.
  - 앱과 방송 확장은 App Group(UserDefaults)으로 방 정보·기기 번호·상태를 나눕니다. 방 열쇠는 그 아이폰 안에만 둡니다.
  - 방송 확장은 메모리가 50MB로 묶여 있습니다. 해상도(긴 쪽 1280)·초당 장수(30)를 함부로 올리지 않습니다.
  - 아이폰 앱이 보내는 '멈춤'은 `{type:'paused', app:true}`입니다(웹 모니터가 앱에 맞는 안내를 띄움).
  - `Shareview.xcodeproj`는 `project.yml`(XcodeGen)로 만들어 쓰고 저장소에 넣지 않습니다. 사용자는 `open-in-xcode.command`로 엽니다.
- `public/`는 빌드 도구 없는 바닐라 JS입니다. 서버의 CSP가 `'self'`(+ 같은 주소의 `ws://`)만 허용하므로 **인라인 `<script>`·`<style>`·`style=""` 속성은 쓰지 않습니다.** JS에서 `element.style`을 바꾸는 것은 괜찮습니다.
- 주소는 상대 경로로 씁니다(`api/config`, `vendor/…`). Pages에서는 앱이 `/Shareview/public/` 아래에 있습니다.
- `public/vendor/`의 서드파티 파일(qrcode-generator MIT, jsQR Apache-2.0)은 수정하지 않습니다.
- 사용자에게 보이는 문구는 **한국어**로 씁니다. 기기 이름 뒤에 조사가 바로 붙지 않게 씁니다.
  - 예: `'Android 폰' 모니터가` (O), `Android 폰가` (X)
- 사용자 입력이나 다른 기기에서 온 문자열은 `textContent`로만 넣고, `innerHTML`은 쓰지 않습니다.
- 동작이 바뀌면 `tests/e2e.js`에 확인 단계를 함께 추가합니다. 백그라운드·끊김은 `goBackground`/`comeBack`(숨김 + 연결 강제 종료)으로, 페이지 다시 불러오기는 `discardAndReload`로, 저전력 모드는 `lowPowerMode`로 흉내 냅니다.

## 소통 방식

- 한국어로, 친절하고 따뜻한 말투로 답합니다.
- **검증 범위를 정직하게 구분합니다:** 자동 테스트(헤드리스 Chromium, 가짜 화면)로 확인한 것과, 실제 휴대폰(특히 iPhone Safari)·실제 핫스팟에서 확인한 것을 따로 말합니다.

## 로드맵

1. 실제 기기 시험 피드백 반영
2. 앱(`app/` 폴더)
   - iOS(`app/ios/`, Swift): ReplayKit 방송 확장으로 화면 전체 보내기 — 만듦. 다음: 실제 아이폰 확인, NEHotspotConfiguration 자동 접속
   - Android: MediaProjection 화면 보내기, LocalOnlyHotspot으로 Wi-Fi 정보까지 담은 QR
3. PC 확장 모니터 앱(가상 디스플레이), 휴대폰 터치로 PC 조작(DataChannel)
