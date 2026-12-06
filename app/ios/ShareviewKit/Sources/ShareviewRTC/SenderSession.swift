import CoreVideo
import Foundation
import ImageIO
import ShareviewCore
import WebRTC

/// 모니터(웹 페이지)로 화면을 보낸다 — 웹(app.js)의 '보내는 손님'과 같은 동작
///  · 방에 들어가면(welcome) WebRTC 연결을 만들고 offer 를 보낸다. 연결마다 lid(연결 번호)를 붙인다.
///  · 끊기면 5초 뒤부터 '다시 이어 줘'(rehello) → 모니터가 답하면(hostBack) 새 lid 로 연결을 새로 만든다.
///  · 모니터 페이지가 다시 열리면(back) 곧바로 다시 잇는다. 모니터가 끝내면(bye) 함께 끝낸다.
///  · 화면이 그대로면 ReplayKit 이 새 프레임을 주지 않으므로, 마지막 프레임을 1초마다 다시 보내
///    새로 이어진 모니터도 바로 화면을 본다.
public final class SenderSession: NSObject {
    public struct Options {
        public var label = "iPhone"
        public var brokers: [URL] = ShareviewDefaults.brokers
        public var iceServers: [String] = ShareviewDefaults.iceServers
        /// 긴 쪽 최대 픽셀(방송 확장은 메모리가 50MB 로 제한되어 너무 크게 보내지 않는다)
        public var maxLongSide = 1280
        public var maxFps = 30
        public var maxBitrate = 3_000_000
        public var joinTimeout: TimeInterval = 30
        /// 처음 연결을 끝내 못 하면 그만둔다
        public var giveUpFirst: TimeInterval = 60
        /// 연결됐다가 끊긴 뒤 이만큼 돌아오지 않으면 그만둔다
        public var giveUpAfter: TimeInterval = 180

        public init() {}
    }

    /// 상태가 바뀔 때(queue 위에서 불린다)
    public var onStatus: ((SharedStatus) -> Void)?
    /// 스스로 끝났을 때 — 사용자에게 보여 줄 까닭(queue 위에서 불린다)
    public var onFinish: ((String) -> Void)?
    /// 검사·문제 찾기용 기록
    public var log: ((String) -> Void)?

    public let queue: DispatchQueue
    public let room: RelayRoom
    private let options: Options
    private let resume: Bool

    private let factory: RTCPeerConnectionFactory
    private let source: RTCVideoSource
    private let capturer: RTCVideoCapturer
    private let track: RTCVideoTrack

    // queue 위에서만
    private var pc: RTCPeerConnection?
    private var lid: String?
    private var hasRemote = false
    private var pending: [RTCIceCandidate] = []
    private var started = false
    private var joined = false
    private var connected = false
    private var everConnected = false
    private var badSince: Date?
    private var lastTry = Date.distantPast
    private var paused = false
    private var finished = false
    private var healthTimer: DispatchSourceTimer?
    private var lastStatus: SharedStatus?

    // 프레임(ReplayKit 스레드 · queue 양쪽) — frameLock 으로 지킨다
    private let frameLock = NSLock()
    private var framesStopped = false
    private var framesPaused = false
    private var lastFrameNs: Int64 = 0
    private var lastBuffer: RTCCVPixelBuffer?
    private var lastRotation: RTCVideoRotation = ._0
    private var adaptedWidth = 0
    private var adaptedHeight = 0

    private static let sslReady: Bool = RTCInitializeSSL()

    /// deviceId: 이 방에 전에 쓴 기기 번호(있으면 resume: true — 모니터가 '다시 이어 줘'로 받는다)
    public init?(link: ShareLink, deviceId: String?, resume: Bool, options: Options = Options()) {
        _ = SenderSession.sslReady
        let q = DispatchQueue(label: "shareview.sender")
        guard let room = RelayRoom(link: link, id: deviceId, label: options.label, brokers: options.brokers, queue: q) else {
            return nil
        }
        // H.264 는 아이폰 하드웨어 인코더를 쓴다(기본 순서: H.264 → VP8 …, 받는 쪽이 고른다)
        let f = RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(),
                                         decoderFactory: RTCDefaultVideoDecoderFactory())
        let s = f.videoSource(forScreenCast: true)
        queue = q
        self.room = room
        self.options = options
        self.resume = resume
        factory = f
        source = s
        capturer = RTCVideoCapturer(delegate: s)
        track = f.videoTrack(with: s, trackId: "screen")
        super.init()
    }

    /// 중계에 붙어 모니터를 찾는다
    public func start() {
        queue.async { [self] in
            guard !started, !finished else { return }
            started = true
            room.onEvent = { [weak self] event in self?.onRoom(event) }
            room.start(resume: resume, timeout: options.joinTimeout)
            report(.starting, "중계 서버에 연결하는 중…")
            let t = DispatchSource.makeTimerSource(queue: queue)
            t.schedule(deadline: .now() + 1, repeating: 1)
            t.setEventHandler { [weak self] in self?.tick() }
            t.resume()
            healthTimer = t
        }
    }

    /// 화면 한 장을 보낸다(ReplayKit 스레드에서 불러도 된다). 초당 maxFps 장까지만 보낸다.
    public func push(_ pixelBuffer: CVPixelBuffer, orientation: CGImagePropertyOrientation = .up) {
        frameLock.lock()
        defer { frameLock.unlock() }
        guard !framesStopped else { return }
        let now = SenderSession.nowNs()
        guard now - lastFrameNs >= 1_000_000_000 / Int64(max(1, options.maxFps)) - 2_000_000 else { return }
        let buffer = RTCCVPixelBuffer(pixelBuffer: pixelBuffer)
        lastBuffer = buffer
        lastRotation = SenderSession.rotation(for: orientation)
        guard !framesPaused else { return }
        sendFrameLocked(buffer, rotation: lastRotation, timeNs: now)
    }

    /// 방송이 잠시 멈춤/다시 시작 — 모니터에 알린다
    public func setPaused(_ value: Bool) {
        frameLock.lock()
        framesPaused = value
        frameLock.unlock()
        queue.async { [self] in
            guard !finished, paused != value else { return }
            paused = value
            let note: [String: Any] = value ? pausedSignal : ["type": "resumed"]
            if lid != nil { room.signal(note) }
            if value { report(.paused, "잠시 멈췄어요") }
        }
    }

    /// 사용자가 끝냄: 모니터에 '떠남'을 알리고 정리한다. wait 초까지 떠남 글이 나가기를 기다린다.
    public func stop(wait: TimeInterval = 0) {
        let done = DispatchSemaphore(value: 0)
        queue.async { [self] in
            shutdown(status: SharedStatus(state: .stopped, text: "보내기를 마쳤어요")) { done.signal() }
        }
        if wait > 0 { _ = done.wait(timeout: .now() + wait) }
    }

    /// 검사용: 네트워크가 끊긴 것처럼 WebRTC 연결만 닫는다(중계·방은 그대로)
    public func debugDropConnection() {
        queue.async { [self] in
            log?("debug: drop peer connection")
            closePeerConnection()
        }
    }

    // MARK: - 방 소식

    private func onRoom(_ event: RelayRoom.Event) {
        guard !finished else { return }
        switch event {
        case .relays(let ready, let total):
            log?("relays \(ready)/\(total)")
            if !joined { report(ready > 0 ? .waiting : .starting, ready > 0 ? "모니터를 찾는 중…" : "중계 서버에 연결하는 중…") }
        case .joined(let hostLabel):
            log?("joined host=\(hostLabel)")
            joined = true
            badSince = Date()
            report(.connecting, "모니터와 연결하는 중…")
            connect()
        case .joinFailed(let message):
            fail(message)
        case .hostBack:
            log?("host back → new connection")
            connect()
        case .hostReopened:
            log?("host reopened")
            lastTry = .distantPast
            requestRejoin(force: true)
        case .roomFull:
            fail("그사이 다른 기기가 이 모니터에 연결했어요")
        case .roomClosed:
            fail("모니터가 연결을 끝냈어요")
        case .signal(let data):
            onSignal(data)
        }
    }

    private func onSignal(_ data: [String: Any]) {
        let type = data["type"] as? String
        if type == "reconnect" { // 모니터가 돌아와 보니 끊겨 있다 — 다시 잇기를 시작한다
            requestRejoin(force: true)
            return
        }
        guard let pc else { return }
        if let l = data["lid"] as? String, l != lid { return } // 옛 연결에 대한 답
        if type == "description",
           let d = data["description"] as? [String: Any], d["type"] as? String == "answer",
           let sdp = d["sdp"] as? String {
            log?("answer received")
            pc.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp)) { [weak self] error in
                guard let self else { return }
                self.queue.async {
                    guard pc === self.pc else { return }
                    if let error {
                        self.log?("setRemoteDescription failed: \(error.localizedDescription)")
                        return
                    }
                    self.hasRemote = true
                    for c in self.pending { pc.add(c) { _ in } }
                    self.pending.removeAll()
                }
            }
        } else if type == "candidate", let c = data["candidate"] as? [String: Any],
                  let s = c["candidate"] as? String, !s.isEmpty {
            let index = (c["sdpMLineIndex"] as? NSNumber)?.int32Value ?? 0
            let candidate = RTCIceCandidate(sdp: s, sdpMLineIndex: index, sdpMid: c["sdpMid"] as? String)
            if hasRemote {
                pc.add(candidate) { _ in }
            } else {
                pending.append(candidate)
            }
        }
    }

    // MARK: - WebRTC 연결

    /// 모니터와 연결을 (새로) 만든다 — 다시 이을 때도 이것을 부른다
    private func connect() {
        guard !finished else { return }
        closePeerConnection()
        let config = RTCConfiguration()
        config.iceServers = [RTCIceServer(urlStrings: options.iceServers)]
        config.sdpSemantics = .unifiedPlan
        config.continualGatheringPolicy = .gatherContinually
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let made: RTCPeerConnection? = factory.peerConnection(with: config, constraints: constraints, delegate: self)
        guard let pc = made else {
            fail("화면 보내기를 준비하지 못했어요")
            return
        }
        let lid = randomId(6)
        self.pc = pc
        self.lid = lid
        let sender: RTCRtpSender? = pc.add(track, streamIds: ["shareview"])
        if let sender { limit(sender) }
        log?("offer lid=\(lid)")
        pc.offer(for: constraints) { [weak self] sdp, error in
            guard let self else { return }
            self.queue.async {
                guard pc === self.pc, let sdp else {
                    if let error { self.log?("offer failed: \(error.localizedDescription)") }
                    return
                }
                pc.setLocalDescription(sdp) { [weak self] error in
                    guard let self else { return }
                    self.queue.async {
                        guard pc === self.pc, error == nil else { return }
                        self.room.signal(["type": "description", "description": ["type": "offer", "sdp": sdp.sdp], "lid": lid])
                        if self.paused { self.room.signal(self.pausedSignal) }
                    }
                }
            }
        }
        refreshFrame(force: true)
    }

    /// 화면 공유에 맞게: 글자가 또렷하도록 해상도를 지키고, 비트레이트·초당 장수를 묶는다
    private func limit(_ sender: RTCRtpSender) {
        let params = sender.parameters
        for e in params.encodings {
            e.maxBitrateBps = NSNumber(value: options.maxBitrate)
            e.maxFramerate = NSNumber(value: options.maxFps)
        }
        params.degradationPreference = NSNumber(value: RTCDegradationPreference.maintainResolution.rawValue)
        sender.parameters = params
    }

    private func closePeerConnection() {
        pc?.close()
        pc = nil
        lid = nil
        hasRemote = false
        pending.removeAll()
        connected = false
    }

    private var pausedSignal: [String: Any] { ["type": "paused", "ios": false, "app": true] }

    /// 1초마다: 연결 감시(웹 app.js checkHealth 의 손님 쪽과 같다) · 멈춘 화면 다시 보내기
    private func tick() {
        guard !finished else { return }
        refreshFrame(force: false)
        guard joined else {
            if let s = lastStatus { report(s.state, s.text) } // 앱이 '아직 살아 있음'을 알도록 5초마다 새로 적는다
            return
        }
        let now = Date()
        if connected {
            badSince = nil
            everConnected = true
            report(paused ? .paused : .live, paused ? "잠시 멈췄어요" : "모니터로 보내는 중")
            return
        }
        let since = badSince ?? now
        badSince = since
        let bad = now.timeIntervalSince(since)
        if bad > (everConnected ? options.giveUpAfter : options.giveUpFirst) {
            fail(everConnected ? "모니터와 연결이 끊겼어요. 모니터의 QR을 다시 찍어 주세요"
                : "모니터와 직접 연결하지 못했어요. 두 기기를 같은 Wi-Fi에 연결해 보세요")
            return
        }
        report(everConnected ? .reconnecting : .connecting, everConnected ? "모니터와 다시 연결하는 중…" : "모니터와 연결하는 중…")
        let first: TimeInterval = everConnected ? 5 : 12
        let every: TimeInterval = everConnected ? 10 : 12
        if bad > first && now.timeIntervalSince(lastTry) > every { requestRejoin(force: false) }
    }

    /// 모니터에게 '다시 이어 줘'. 너무 자주 보내지 않는다(연결을 새로 만드는 중에 또 만들지 않게)
    private func requestRejoin(force: Bool) {
        let now = Date()
        if force && now.timeIntervalSince(lastTry) < 3 { return }
        lastTry = now
        log?("rehello")
        room.rehello()
    }

    private func fail(_ message: String) {
        guard !finished else { return }
        log?("finish: \(message)")
        shutdown(status: SharedStatus(state: .failed, text: message), then: nil)
        onFinish?(message)
    }

    private func shutdown(status: SharedStatus, then done: (() -> Void)?) {
        guard !finished else {
            done?()
            return
        }
        frameLock.lock()
        framesStopped = true
        lastBuffer = nil
        frameLock.unlock()
        report(status.state, status.text)
        finished = true
        healthTimer?.cancel()
        healthTimer = nil
        closePeerConnection()
        room.leave(then: done)
    }

    private func report(_ state: SharedStatus.State, _ text: String) {
        guard !finished else { return }
        if let last = lastStatus, last.state == state, last.text == text, Date().timeIntervalSince(last.at) < 5 { return }
        let status = SharedStatus(state: state, text: text)
        lastStatus = status
        onStatus?(status)
    }

    // MARK: - 프레임

    /// 화면이 그대로여서 새 프레임이 없으면 마지막 프레임을 다시 보낸다(새로 이어진 모니터도 화면을 바로 보게)
    private func refreshFrame(force: Bool) {
        frameLock.lock()
        defer { frameLock.unlock() }
        guard !framesStopped, !framesPaused, let buffer = lastBuffer else { return }
        let now = SenderSession.nowNs()
        guard force || now - lastFrameNs > 1_000_000_000 else { return }
        sendFrameLocked(buffer, rotation: lastRotation, timeNs: now)
    }

    private func sendFrameLocked(_ buffer: RTCCVPixelBuffer, rotation: RTCVideoRotation, timeNs: Int64) {
        lastFrameNs = timeNs
        let w = Int(buffer.width)
        let h = Int(buffer.height)
        if w != adaptedWidth || h != adaptedHeight {
            // 비율은 그대로 두고(잘리지 않게) 긴 쪽만 maxLongSide 로 줄인다
            adaptedWidth = w
            adaptedHeight = h
            let scale = min(1.0, Double(options.maxLongSide) / Double(max(1, max(w, h))))
            let tw = max(2, Int((Double(w) * scale).rounded()) & ~1)
            let th = max(2, Int((Double(h) * scale).rounded()) & ~1)
            source.adaptOutputFormat(toWidth: Int32(tw), height: Int32(th), fps: Int32(options.maxFps))
        }
        source.capturer(capturer, didCapture: RTCVideoFrame(buffer: buffer, rotation: rotation, timeStampNs: timeNs))
    }

    private static func nowNs() -> Int64 { Int64(DispatchTime.now().uptimeNanoseconds) }

    /// ReplayKit 의 화면 방향 → WebRTC 회전(받는 쪽이 바로 세워 보여 준다)
    static func rotation(for orientation: CGImagePropertyOrientation) -> RTCVideoRotation {
        switch orientation {
        case .left: return ._90
        case .down: return ._180
        case .right: return ._270
        default: return ._0
        }
    }
}

// MARK: - RTCPeerConnectionDelegate (WebRTC 스레드에서 불린다 → queue 로 옮긴다)

extension SenderSession: RTCPeerConnectionDelegate {
    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}

    public func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        queue.async { [weak self] in
            guard let self, peerConnection === self.pc, let lid = self.lid else { return }
            var c: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
            if let mid = candidate.sdpMid { c["sdpMid"] = mid }
            self.room.signal(["type": "candidate", "candidate": c, "lid": lid])
        }
    }

    public func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}

    public func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCPeerConnectionState) {
        queue.async { [weak self] in
            guard let self, peerConnection === self.pc else { return }
            let now = newState == .connected
            if now != self.connected {
                self.log?(now ? "connection connected" : "connection lost (state \(newState.rawValue))")
            }
            self.connected = now
            if now {
                self.badSince = nil
                self.everConnected = true
                self.report(self.paused ? .paused : .live, self.paused ? "잠시 멈췄어요" : "모니터로 보내는 중")
                self.refreshFrame(force: true)
            }
        }
    }
}
