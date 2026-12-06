#!/bin/bash
# Shareview 아이폰 앱: Xcode 프로젝트를 만들고 Xcode 로 엽니다. (Finder 에서 더블클릭)
cd "$(dirname "$0")" || exit 1

pause() { read -n 1 -s -r -p "아무 키나 누르면 이 창이 닫힙니다"; echo; }

# 1) Xcode 가 있나
if [ ! -d "/Applications/Xcode.app" ] && ! mdfind "kMDItemCFBundleIdentifier == 'com.apple.dt.Xcode'" 2>/dev/null | grep -q .; then
  echo "Xcode 가 설치되어 있지 않아요."
  echo "App Store 에서 'Xcode'(무료)를 설치하고, 한 번 실행해 추가 구성 요소 설치까지 마친 뒤 이 파일을 다시 실행해 주세요."
  open "macappstore://apps.apple.com/app/id497799835" 2>/dev/null
  pause
  exit 1
fi

# 2) 프로젝트를 만드는 도구(XcodeGen) — 있으면 쓰고, 없으면 이 폴더(.tools) 안에만 내려받는다
XG=""
if command -v xcodegen >/dev/null 2>&1; then
  XG="xcodegen"
elif [ -x ".tools/xcodegen/bin/xcodegen" ]; then
  XG=".tools/xcodegen/bin/xcodegen"
else
  echo "프로젝트를 만드는 도구(XcodeGen)를 내려받는 중…"
  mkdir -p .tools
  if curl -fsSL -o .tools/xcodegen.zip "https://github.com/yonaskolb/XcodeGen/releases/download/2.49.0/xcodegen.zip" \
    && unzip -q -o .tools/xcodegen.zip -d .tools; then
    XG=".tools/xcodegen/bin/xcodegen"
  else
    echo "XcodeGen 을 내려받지 못했어요. 인터넷 연결을 확인하고 다시 실행해 주세요."
    pause
    exit 1
  fi
fi

# 3) Shareview.xcodeproj 만들기
if ! "$XG" generate --spec project.yml; then
  echo "프로젝트를 만들지 못했어요. 위 메시지를 확인해 주세요."
  pause
  exit 1
fi

echo ""
echo "✅ Shareview.xcodeproj 를 만들었어요. Xcode 를 엽니다."
echo "   처음 열면 WebRTC(약 50MB)를 내려받느라 1~2분 걸릴 수 있어요."
echo "   다음 순서는 app/ios/README.md 의 '3. Xcode 에서'를 따라 해 주세요."
open Shareview.xcodeproj
