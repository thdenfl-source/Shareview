import Foundation

/// 방에 '보내는 손님'으로 들어간다 — 웹(relay.js openRoom / join)의 손님 쪽과 같은 규칙
///   손님 → hello(역할 · 이름)를 welcome 이 올 때까지 1.5초마다 → 모니터(호스트)가 welcome 또는 full
///   sig(o: 받는 기기) — WebRTC 신호 · bye — 떠남
///   다시 잇기: hello(re, n) 를 2.5초마다 세 번까지 → 호스트가 welcome(n) → hostBack
///   back: 모니터 페이지가 다시 열렸다 → 곧바로 다시 잇는다
/// 모든 일은 queue(직렬) 위에서 한다. 바깥에서 부를 때도 queue 위에서 불러야 한다.
public final class RelayRoom {
    public enum Event {
        case relays(ready: Int, total: Int)
        case joined(hostLabel: String)
        case joinFailed(String)
        case hostBack
        case hostReopened
        case roomFull
        case roomClosed
        case signal([String: Any])
    }

    public static let topicPrefix = "shareview/v1/"

    public let link: ShareLink
    /// 이 기기 번호(randomId(9) = 12글자). 같은 방에 다시 들어갈 때 같은 번호를 쓰면 모니터가 '다시 이어 줘'로 받는다.
    public let id: String
    public let label: String
    public let role = "send"
    public private(set) var hostId: String?
    public private(set) var hostLabel = ""
    public private(set) var closed = false
    public var onEvent: (Event) -> Void = { _ in }

    private let queue: DispatchQueue
    private let sealer: Sealer
    private let brokers: [URL]
    private var links: [MQTTLink] = []
    private var seen = Set<String>()
    private var seenOrder: [String] = []
    private var backlog: [(text: String, at: Date)] = []
    private var ticker: DispatchSourceTimer?
    private var helloTimer: DispatchSourceTimer?
    private var joinLimit: DispatchWorkItem?
    private var hello: [String: Any] = [:]
    private var joining = false
    private var reN: String?

    /// id: 저장해 둔 기기 번호(12글자). 없거나 모양이 다르면 새로 만든다.
    public init?(link: ShareLink, id: String?, label: String, brokers: [URL], queue: DispatchQueue) {
        guard link.hostRole == .recv, let sealer = Sealer(keyB64: link.key), !brokers.isEmpty else { return nil }
        self.link = link
        if let id, id.utf8.count == 12, ShareLink.valid(id, min: 12, max: 12) {
            self.id = id
        } else {
            self.id = randomId(9)
        }
        self.label = String(label.prefix(40))
        self.sealer = sealer
        self.brokers = brokers
        self.queue = queue
    }

    public var relayStatus: (ready: Int, total: Int) { (links.filter { $0.ready }.count, links.count) }

    /// 중계에 붙고 모니터에게 들어가겠다고 알린다. resume: 이 기기 번호로 전에 들어간 적이 있다(다시 잇기로 들어간다)
    public func start(resume: Bool, timeout: TimeInterval = 30) {
        guard links.isEmpty, !closed else { return }
        let topic = RelayRoom.topicPrefix + link.room
        links = brokers.map { url in
            MQTTLink(url: url, topic: topic, queue: queue,
                     onText: { [weak self] text in self?.deliver(text) },
                     onState: { [weak self] in self?.relaysChanged() })
        }
        for l in links { l.open() }

        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 1, repeating: 1)
        t.setEventHandler { [weak self] in self?.links.forEach { $0.tick() } }
        t.resume()
        ticker = t

        hello = ["t": "hello", "role": role, "label": label]
        if resume {
            hello["re"] = 1
            hello["n"] = randomId(6)
        }
        joining = true
        let h = DispatchSource.makeTimerSource(queue: queue)
        h.schedule(deadline: .now() + 1.5, repeating: 1.5)
        h.setEventHandler { [weak self] in
            guard let self, self.joining, self.relayStatus.ready > 0 else { return }
            self.send(self.hello)
        }
        h.resume()
        helloTimer = h

        let limit = DispatchWorkItem { [weak self] in
            guard let self, self.joining else { return }
            self.endJoin()
            self.onEvent(.joinFailed(self.relayStatus.ready > 0
                ? "모니터를 찾지 못했어요. 모니터 화면(QR)이 아직 열려 있는지 확인해 주세요"
                : "중계 서버에 연결하지 못했어요. 인터넷 연결을 확인해 주세요"))
        }
        joinLimit = limit
        queue.asyncAfter(deadline: .now() + timeout, execute: limit)
    }

    /// 모든 중계로 보낸다. 중계가 모두 끊겼으면 모아 두었다가(30초 안의 것만) 다시 붙으면 보낸다.
    @discardableResult
    public func send(_ object: [String: Any]) -> Bool {
        guard !closed else { return false }
        var msg = object
        msg["f"] = id
        msg["m"] = randomId(8)
        guard let text = try? sealer.seal(json: msg) else { return false }
        var sent = false
        for l in links {
            if l.publish(text) { sent = true }
        }
        if !sent {
            backlog.append((text, Date()))
            if backlog.count > 100 { backlog.removeFirst() }
        }
        return sent
    }

    /// WebRTC 신호를 모니터에게
    public func signal(_ data: [String: Any]) {
        guard let hostId else { return }
        send(["t": "sig", "o": hostId, "data": data])
    }

    /// 연결이 끊겼으니 다시 이어 달라고 모니터에게 알린다(같은 n 으로 세 번까지)
    public func rehello() {
        guard !closed, hostId != nil else { return }
        let n = randomId(6)
        reN = n
        sendRehello(n: n, left: 3)
    }

    /// 네트워크가 바뀌었을 때 — 중계에 곧바로 다시 붙는다
    public func wake() {
        for l in links { l.wake() }
    }

    /// 떠난다(bye). done 은 떠남 글이 나갈 틈(0.3초)을 둔 뒤 불린다.
    public func leave(then done: (() -> Void)? = nil) {
        guard !closed else {
            done?()
            return
        }
        send(["t": "bye"])
        closed = true
        endJoin()
        ticker?.cancel()
        ticker = nil
        queue.asyncAfter(deadline: .now() + 0.3) { [links] in
            for l in links { l.close() }
            done?()
        }
    }

    // MARK: - 안쪽

    private func sendRehello(n: String, left: Int) {
        guard !closed, reN == n, left > 0 else { return }
        send(["t": "hello", "role": role, "label": label, "re": 1, "n": n])
        queue.asyncAfter(deadline: .now() + 2.5) { [weak self] in self?.sendRehello(n: n, left: left - 1) }
    }

    private func endJoin() {
        joining = false
        helloTimer?.cancel()
        helloTimer = nil
        joinLimit?.cancel()
        joinLimit = nil
    }

    private func relaysChanged() {
        flush()
        if joining && relayStatus.ready > 0 {
            send(hello) // 중계에 붙자마자 한 번(그다음은 1.5초마다)
        }
        let s = relayStatus
        onEvent(.relays(ready: s.ready, total: s.total))
    }

    private func flush() {
        guard !backlog.isEmpty, !closed else { return }
        let now = Date()
        let keep = backlog.filter { now.timeIntervalSince($0.at) < 30 }
        backlog.removeAll()
        for b in keep {
            var sent = false
            for l in links {
                if l.publish(b.text) { sent = true }
            }
            if !sent { backlog.append(b) }
        }
    }

    private func deliver(_ text: String) {
        guard !closed, text.utf8.count <= 200_000, let m = sealer.openJSON(text) else { return }
        guard let from = m["f"] as? String, from != id else { return } // 내 글이 되돌아온 것
        if let mid = m["m"] as? String {
            if seen.contains(mid) { return } // 다른 중계로 이미 받음
            seen.insert(mid)
            seenOrder.append(mid)
            if seenOrder.count > 600 { seen.remove(seenOrder.removeFirst()) }
        }
        if let to = m["o"] as? String, to != id { return } // 다른 기기에게 간 글
        handle(m, from: from)
    }

    private func handle(_ m: [String: Any], from: String) {
        let n = m["n"] as? String
        switch m["t"] as? String {
        case "welcome":
            if hostId == nil {
                hostId = from
                hostLabel = String(((m["label"] as? String) ?? "").prefix(40))
                if joining {
                    endJoin()
                    onEvent(.joined(hostLabel: hostLabel))
                }
            } else if from == hostId, let n, n == reN {
                reN = nil // 다시 잇기 요청에 모니터가 답했다
                onEvent(.hostBack)
            }
        case "full":
            if hostId == nil, joining {
                endJoin()
                onEvent(.joinFailed("이 모니터는 이미 다른 화면을 받고 있어요"))
            } else if from == hostId, let n, n == reN {
                reN = nil // 그새 다른 기기가 자리를 이어받았다
                onEvent(.roomFull)
            }
        case "sig":
            if from == hostId { onEvent(.signal((m["data"] as? [String: Any]) ?? [:])) }
        case "bye":
            if from == hostId { onEvent(.roomClosed) }
        case "back":
            if from == hostId { onEvent(.hostReopened) } // 모니터 페이지가 다시 열렸다
        default:
            break
        }
    }
}
