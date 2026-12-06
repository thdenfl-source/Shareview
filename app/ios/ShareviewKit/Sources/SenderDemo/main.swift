// sv-sender-demo — 아이폰 방송 확장과 같은 코드(SenderSession)로, Mac 에서 움직이는 가짜 아이폰 화면을
// 웹 모니터에 보내 본다. GitHub Actions(macOS)의 tests/ios-e2e.js 가 쓴다.
//
//   swift run sv-sender-demo --link '<모니터 QR 주소>' [--broker ws://…/mqtt …] [--id-file 경로] [--label 이름]
//
// 표준 입력 명령: pause · resume · drop(WebRTC 연결만 끊기) · stop(떠남 글을 보내고 끝)
// 표준 출력: "STATUS <상태> <글>", "LOG <글>", "FINISHED <까닭>", "STOPPED"
import CoreVideo
import Foundation
import ShareviewCore
import ShareviewRTC

setvbuf(stdout, nil, _IOLBF, 0) // 파이프로 읽는 검사 도구가 바로 받게 줄마다 내보낸다

func arg(_ name: String) -> [String] {
    var out: [String] = []
    let a = CommandLine.arguments
    var i = 1
    while i < a.count {
        if a[i] == name, i + 1 < a.count {
            out.append(a[i + 1])
            i += 1
        }
        i += 1
    }
    return out
}

guard let linkText = arg("--link").first, let link = ShareLink.parse(linkText), link.hostRole == .recv else {
    print("사용법: sv-sender-demo --link '<모니터 QR 주소(h=r)>' [--broker ws://…] [--id-file 경로] [--label 이름]")
    exit(64)
}

// 기기 번호를 파일에 두면, 다시 실행했을 때 같은 자리로 돌아간다(방송을 멈췄다 다시 시작한 아이폰처럼)
var deviceId: String?
var resume = false
if let file = arg("--id-file").first {
    if let saved = try? String(contentsOfFile: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
       saved.utf8.count == 12 {
        deviceId = saved
        resume = true
    } else {
        let id = randomId(9)
        try? id.write(toFile: file, atomically: true, encoding: .utf8)
        deviceId = id
    }
}

var options = SenderSession.Options()
options.label = arg("--label").first ?? "Mac 검사기"
let brokers = arg("--broker").compactMap { URL(string: $0) }
if !brokers.isEmpty { options.brokers = brokers }
if arg("--no-stun").first == "1" { options.iceServers = [] }

guard let session = SenderSession(link: link, deviceId: deviceId, resume: resume, options: options) else {
    print("FINISHED 링크를 열 수 없어요")
    exit(65)
}
session.log = { print("LOG \($0)") }
session.onStatus = { print("STATUS \($0.state.rawValue) \($0.text)") }
session.onFinish = { message in
    print("FINISHED \(message)")
    DispatchQueue.global().asyncAfter(deadline: .now() + 0.6) { exit(3) }
}
print("LOG id=\(session.room.id) resume=\(resume)")
session.start()

// ── 가짜 아이폰 화면: 1170×2532(아이폰 13), ReplayKit 과 같은 NV12(420f). 막대가 움직인다 ──
let width = 1170
let height = 2532
var pool: CVPixelBufferPool?
let attrs: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
    kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
]
CVPixelBufferPoolCreate(kCFAllocatorDefault, nil, attrs as CFDictionary, &pool)

var frameNo = 0
func makeFrame() -> CVPixelBuffer? {
    guard let pool else { return nil }
    var made: CVPixelBuffer?
    CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &made)
    guard let pb = made else { return nil }
    frameNo += 1
    CVPixelBufferLockBaseAddress(pb, [])
    if let y = CVPixelBufferGetBaseAddressOfPlane(pb, 0) {
        let stride = CVPixelBufferGetBytesPerRowOfPlane(pb, 0)
        let barX = (frameNo * 12) % (width - 120)
        let bandY = (frameNo * 20) % (height - 200)
        for row in 0..<height {
            let line = y + row * stride
            if row >= bandY && row < bandY + 200 {
                memset(line, 200, width) // 가로 띠
            } else {
                memset(line, 40, width) // 어두운 바탕
                memset(line + barX, 235, 120) // 세로 막대
            }
        }
    }
    if let uv = CVPixelBufferGetBaseAddressOfPlane(pb, 1) {
        memset(uv, 128, CVPixelBufferGetBytesPerRowOfPlane(pb, 1) * CVPixelBufferGetHeightOfPlane(pb, 1)) // 무채색
    }
    CVPixelBufferUnlockBaseAddress(pb, [])
    return pb
}

let frames = DispatchQueue(label: "demo.frames")
let frameTimer = DispatchSource.makeTimerSource(queue: frames)
frameTimer.schedule(deadline: .now() + 0.5, repeating: 1.0 / 30)
var still = false // still: 화면이 멈춘 것처럼 프레임을 보내지 않는다(아이폰에서 화면이 그대로일 때)
frameTimer.setEventHandler {
    if still { return }
    if let pb = makeFrame() { session.push(pb, orientation: .up) }
}
frameTimer.resume()

// ── 명령 ──
DispatchQueue.global().async {
    while let line = readLine() {
        switch line.trimmingCharacters(in: .whitespaces) {
        case "pause": session.setPaused(true)
        case "resume": session.setPaused(false)
        case "drop": session.debugDropConnection()
        case "still": frames.async { still = true }
        case "move": frames.async { still = false }
        case "stop":
            session.stop(wait: 1.5)
            print("STOPPED")
            exit(0)
        default: print("LOG 알 수 없는 명령: \(line)")
        }
    }
    // 검사 도구가 사라졌다(표준 입력이 닫힘) — 떠남 글을 보내고 끝낸다
    session.stop(wait: 1.0)
    exit(0)
}

dispatchMain()
