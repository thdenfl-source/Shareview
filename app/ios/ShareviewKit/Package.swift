// swift-tools-version:5.9
// Shareview 아이폰 앱이 쓰는 공통 코드
//  · ShareviewCore — QR 링크 · 암호(AES-GCM) · 중계(MQTT) · 방 규칙. 웹(public/relay.js)과 똑같이 말한다.
//  · ShareviewRTC  — WebRTC 로 화면을 보낸다(방송 확장이 쓴다).
//  · sv-sender-demo — Mac 에서 움직이는 가짜 화면을 웹 모니터로 보내 보는 검사 도구(GitHub Actions 에서 쓴다).
import PackageDescription

let package = Package(
    name: "ShareviewKit",
    platforms: [.iOS(.v15), .macOS(.v12)],
    products: [
        .library(name: "ShareviewCore", targets: ["ShareviewCore"]),
        .library(name: "ShareviewRTC", targets: ["ShareviewRTC"]),
        .executable(name: "sv-sender-demo", targets: ["SenderDemo"]),
    ],
    dependencies: [
        // Google WebRTC 를 미리 빌드한 것(BSD). 판마다 큰 번호가 바뀌므로 정확한 판으로 고정한다.
        .package(url: "https://github.com/stasel/WebRTC.git", exact: "158.0.0"),
    ],
    targets: [
        .target(name: "ShareviewCore"),
        .target(
            name: "ShareviewRTC",
            dependencies: ["ShareviewCore", .product(name: "WebRTC", package: "WebRTC")]
        ),
        .executableTarget(name: "SenderDemo", dependencies: ["ShareviewCore", "ShareviewRTC"]),
        .testTarget(name: "ShareviewCoreTests", dependencies: ["ShareviewCore"]),
    ]
)
