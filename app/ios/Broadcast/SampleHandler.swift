import CoreMedia
import ImageIO
import ReplayKit
import ShareviewCore
import ShareviewRTC
import UIKit

/// 방송 확장(Broadcast Upload Extension): iOS 가 아이폰 화면 전체를 프레임으로 넘겨준다.
/// 앱이 아니라 따로 도는 작은 프로그램이라, 홈 화면이나 다른 앱으로 가도 계속 보낸다.
/// 앱에서 찍은 모니터 QR(App Group)을 읽어 웹 모니터로 보낸다.
final class SampleHandler: RPBroadcastSampleHandler {
    private let store = SharedStore.fromBundle()
    private var session: SenderSession?

    override func broadcastStarted(withSetupInfo setupInfo: [String: NSObject]?) {
        guard let link = store.link, link.hostRole == .recv else {
            finish("먼저 Shareview 앱에서 받을 기기의 QR을 찍어 주세요.")
            return
        }
        let seat = store.deviceId(for: link)
        var options = SenderSession.Options()
        options.label = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        guard let s = SenderSession(link: link, deviceId: seat.id, resume: seat.resume, options: options) else {
            finish("QR 정보를 읽지 못했어요. 앱에서 QR을 다시 찍어 주세요.")
            return
        }
        let store = self.store
        s.onStatus = { status in store.status = status }
        s.onFinish = { [weak self] message in self?.finish(message) }
        session = s
        s.start()
    }

    override func broadcastPaused() {
        session?.setPaused(true)
    }

    override func broadcastResumed() {
        session?.setPaused(false)
    }

    override func broadcastFinished() {
        // 모니터에 '떠남'을 알린다(곧 이 확장이 끝나므로 잠깐 기다린다)
        session?.stop(wait: 1.0)
        session = nil
        if store.status?.state != .failed { // 오류로 끝났으면 그 까닭을 앱에 남겨 둔다
            store.status = SharedStatus(state: .stopped, text: "보내기를 마쳤어요")
        }
    }

    override func processSampleBuffer(_ sampleBuffer: CMSampleBuffer, with sampleBufferType: RPSampleBufferType) {
        guard sampleBufferType == .video, let session, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        var orientation = CGImagePropertyOrientation.up
        if let n = CMGetAttachment(sampleBuffer, key: RPVideoSampleOrientationKey as CFString, attachmentModeOut: nil) as? NSNumber,
           let o = CGImagePropertyOrientation(rawValue: n.uint32Value) {
            orientation = o
        }
        session.push(pixelBuffer, orientation: orientation)
    }

    /// 사용자에게 까닭을 보여 주고 방송을 끝낸다
    private func finish(_ message: String) {
        store.status = SharedStatus(state: .failed, text: message)
        let error = NSError(domain: "Shareview", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
        finishBroadcastWithError(error)
    }
}
