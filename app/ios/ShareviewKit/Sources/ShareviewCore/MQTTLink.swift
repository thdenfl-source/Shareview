import Foundation

/// 중계 한 곳(웹소켓 위 MQTT)에 붙어 방 토픽을 구독한다 — 웹(relay.js mqttLink)과 같은 동작
///  · 끊기면 점점 길게 기다렸다 다시 붙는다(0.5초 → 최대 15초)
///  · 20초마다 ping, 8초 안에 아무 답이 없으면 '열린 척만 하는' 소켓으로 보고 새로 붙는다
/// 모든 일은 queue(직렬) 위에서 한다. 바깥에서 부를 때도 queue 위에서 불러야 한다.
final class MQTTLink: NSObject, URLSessionWebSocketDelegate {
    static let pingInterval: TimeInterval = 20
    static let answerWait: TimeInterval = 8
    static let openWait: TimeInterval = 12

    let url: URL
    let topic: String
    private(set) var ready = false

    private let queue: DispatchQueue
    private let onText: (String) -> Void
    private let onState: () -> Void
    private var closed = false
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var openedAt = Date.distantPast
    private var parser = MQTT.Parser()
    private var fails = 0
    private var lastRx = Date.distantPast
    private var lastPing = Date.distantPast
    private var retryItem: DispatchWorkItem?

    init(url: URL, topic: String, queue: DispatchQueue, onText: @escaping (String) -> Void, onState: @escaping () -> Void) {
        self.url = url
        self.topic = topic
        self.queue = queue
        self.onText = onText
        self.onState = onState
        super.init()
        let ops = OperationQueue()
        ops.underlyingQueue = queue
        ops.maxConcurrentOperationCount = 1
        session = URLSession(configuration: .default, delegate: self, delegateQueue: ops)
    }

    func open() {
        guard !closed, task == nil, let session else { return }
        retryItem?.cancel()
        retryItem = nil
        let t = session.webSocketTask(with: url, protocols: ["mqtt"])
        task = t
        parser = MQTT.Parser()
        openedAt = Date()
        t.resume()
        receive(t)
    }

    /// 1초마다: 붙는 중에 멈춘 소켓 · ping 에 답이 없는 소켓은 버리고 다시 붙는다
    func tick() {
        guard !closed else { return }
        let now = Date()
        if !ready {
            if let t = task, now.timeIntervalSince(openedAt) > MQTTLink.openWait { drop(t) }
            return
        }
        if lastRx < lastPing && now.timeIntervalSince(lastPing) > MQTTLink.answerWait {
            reconnectNow()
            return
        }
        if now.timeIntervalSince(lastPing) >= MQTTLink.pingInterval { ping() }
    }

    /// 네트워크가 돌아왔을 때: 끊겼으면 바로 붙고, 붙어 있으면 살아 있는지 확인한다
    func wake() {
        guard !closed else { return }
        if ready {
            ping()
        } else if task == nil {
            fails = 0
            open()
        }
    }

    @discardableResult
    func publish(_ text: String) -> Bool {
        guard ready, let t = task else { return false }
        send(MQTT.publish(topic: topic, text: text), on: t)
        return true
    }

    func close() {
        closed = true
        ready = false
        retryItem?.cancel()
        retryItem = nil
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
        session?.invalidateAndCancel() // 세션이 붙잡고 있던 delegate(self)를 놓는다
        session = nil
    }

    // MARK: - 안쪽

    private func receive(_ t: URLSessionWebSocketTask) {
        t.receive { [weak self] result in
            guard let self else { return }
            self.queue.async { self.received(result, on: t) }
        }
    }

    private func received(_ result: Result<URLSessionWebSocketTask.Message, Error>, on t: URLSessionWebSocketTask) {
        guard t === task else { return } // 버린 소켓
        switch result {
        case .failure:
            drop(t)
        case .success(let message):
            lastRx = Date()
            let data: Data
            switch message {
            case .data(let d): data = d
            case .string(let s): data = Data(s.utf8)
            @unknown default: data = Data()
            }
            for packet in parser.feed(data) {
                switch packet {
                case .connack:
                    send(MQTT.subscribe(topic: topic), on: t) // 붙었다 → 방 구독
                case .suback:
                    if !ready { // 이제 주고받을 수 있다
                        ready = true
                        fails = 0
                        lastPing = lastRx // 다음 ping 은 20초 뒤에
                        onState()
                    }
                case .publish(let tp, let text):
                    if tp == topic { onText(text) }
                case .other:
                    break
                }
                if t !== task { return } // 글을 처리하다 닫혔다
            }
            receive(t)
        }
    }

    private func send(_ data: Data, on t: URLSessionWebSocketTask) {
        t.send(.data(data)) { [weak self] error in
            guard error != nil, let self else { return }
            self.queue.async { self.drop(t) }
        }
    }

    private func ping() {
        lastPing = Date()
        if let t = task { send(MQTT.ping, on: t) }
    }

    private func drop(_ t: URLSessionWebSocketTask) {
        guard t === task else { return }
        task = nil
        t.cancel(with: .goingAway, reason: nil)
        let was = ready
        ready = false
        if was { onState() }
        retry()
    }

    private func reconnectNow() {
        if let t = task {
            task = nil
            t.cancel(with: .goingAway, reason: nil)
        }
        let was = ready
        ready = false
        fails = 0
        if was { onState() }
        open()
    }

    private func retry() {
        guard !closed else { return }
        fails += 1
        let delay = min(15.0, 0.5 * pow(2.0, Double(min(fails, 5))))
        let item = DispatchWorkItem { [weak self] in self?.open() }
        retryItem?.cancel()
        retryItem = item
        queue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    // MARK: - URLSessionWebSocketDelegate (delegate 큐 = queue)

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol proto: String?) {
        guard webSocketTask === task else { return }
        send(MQTT.connect(clientId: "sv" + randomId(6)), on: webSocketTask)
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        drop(webSocketTask)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let t = task as? URLSessionWebSocketTask { drop(t) }
    }
}
