import Foundation

/// 앱과 방송 확장이 함께 쓰는 기본값
public enum ShareviewDefaults {
    /// 웹(relay.js PUBLIC_BROKERS)과 같은 공개 중계
    public static let brokers: [URL] = [
        "wss://broker.hivemq.com:8884/mqtt",
        "wss://broker.emqx.io:8084/mqtt",
        "wss://test.mosquitto.org:8081",
    ].compactMap { URL(string: $0) }

    /// 웹(app.js DEFAULT_ICE)과 같은 STUN
    public static let iceServers = ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"]

    /// 웹 페이지에서 '앱으로 열기'를 누르면 오는 주소: shareview://open#r=…&k=…&h=r
    public static let urlScheme = "shareview"
}

/// 방송 확장이 앱에 알려 주는 지금 상태
public struct SharedStatus: Codable, Equatable {
    public enum State: String, Codable {
        case starting // 중계에 붙는 중
        case waiting // 모니터의 답을 기다림
        case connecting // 모니터와 직접 연결을 만드는 중
        case live // 보내는 중
        case reconnecting // 끊겨서 다시 잇는 중
        case paused // 잠시 멈춤
        case stopped // 끝남
        case failed // 오류로 끝남
    }

    public var state: State
    public var text: String
    public var at: Date

    public init(state: State, text: String, at: Date = Date()) {
        self.state = state
        self.text = text
        self.at = at
    }

    /// 보내는 중인가(끝났거나 오래 소식이 없으면 아님)
    public var isActive: Bool {
        state != .stopped && state != .failed && Date().timeIntervalSince(at) < 15
    }
}

/// 앱 ↔ 방송 확장이 함께 쓰는 저장소(App Group). 방 정보는 이 아이폰 안에만 두고 어디로도 보내지 않는다.
public final class SharedStore {
    public let groupId: String?
    private let defaults: UserDefaults

    public init(groupId: String?) {
        self.groupId = groupId
        defaults = groupId.flatMap { $0.isEmpty ? nil : UserDefaults(suiteName: $0) } ?? .standard
    }

    /// Info.plist 의 SVAppGroup(빌드 설정 SV_APP_GROUP)을 쓴다
    public static func fromBundle() -> SharedStore {
        SharedStore(groupId: Bundle.main.object(forInfoDictionaryKey: "SVAppGroup") as? String)
    }

    /// App Group 이 제대로 설정되었나(아니면 확장이 앱에서 찍은 QR 을 읽지 못한다)
    public var isShared: Bool {
        guard let g = groupId, !g.isEmpty else { return false }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: g) != nil
    }

    /// 앱에서 찍은 모니터 QR
    public var link: ShareLink? {
        get { defaults.string(forKey: "sv.link").flatMap { ShareLink.parse($0) } }
        set {
            defaults.set(newValue?.fragment, forKey: "sv.link")
            defaults.set(Date().timeIntervalSince1970, forKey: "sv.linkAt")
        }
    }

    /// 같은 방이면 같은 기기 번호(모니터가 '다시 이어 줘'로 받는다), 다른 방이면 새 번호
    public func deviceId(for link: ShareLink) -> (id: String, resume: Bool) {
        if defaults.string(forKey: "sv.deviceRoom") == link.room,
           let id = defaults.string(forKey: "sv.deviceId"), ShareLink.valid(id, min: 12, max: 12) {
            return (id, true)
        }
        let id = randomId(9)
        defaults.set(link.room, forKey: "sv.deviceRoom")
        defaults.set(id, forKey: "sv.deviceId")
        return (id, false)
    }

    public var status: SharedStatus? {
        get {
            guard let data = defaults.data(forKey: "sv.status") else { return nil }
            return try? JSONDecoder().decode(SharedStatus.self, from: data)
        }
        set {
            defaults.set(newValue.flatMap { try? JSONEncoder().encode($0) }, forKey: "sv.status")
        }
    }
}
