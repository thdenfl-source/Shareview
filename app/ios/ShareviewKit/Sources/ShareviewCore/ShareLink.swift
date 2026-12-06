import Foundation

/// QR(링크)에 담긴 방 정보 — 웹의 parseLink / linkFragment 와 같은 규칙
///   https://…/Shareview/#r=<방>&k=<열쇠>&h=s|r
///   h=s: QR 을 띄운 기기가 화면을 보냄(이 앱은 받을 수 없음) · h=r: QR 을 띄운 기기가 모니터(이 앱이 화면을 보냄)
public struct ShareLink: Equatable, Codable {
    public enum HostRole: String, Codable {
        case send
        case recv
    }

    public let room: String
    public let key: String
    public let hostRole: HostRole

    public init?(room: String, key: String, hostRole: HostRole) {
        guard ShareLink.valid(room, min: 12, max: 32), ShareLink.valid(key, min: 22, max: 22) else { return nil }
        self.room = room
        self.key = key
        self.hostRole = hostRole
    }

    /// 주소 전체든, # 뒤만이든, 앱 주소(shareview://open#… 또는 ?…)든 받는다. 아니면 nil
    public static func parse(_ text: String) -> ShareLink? {
        let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let frag: Substring
        if let i = s.firstIndex(of: "#") {
            frag = s[s.index(after: i)...]
        } else if let i = s.firstIndex(of: "?") {
            frag = s[s.index(after: i)...]
        } else {
            frag = Substring(s)
        }
        var params: [String: String] = [:]
        for pair in frag.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let name = decode(kv[0])
            if params[name] == nil { params[name] = kv.count > 1 ? decode(kv[1]) : "" } // URLSearchParams.get 처럼 첫 값
        }
        guard let room = params["r"], let key = params["k"], let h = params["h"] else { return nil }
        let role: HostRole
        switch h {
        case "s": role = .send
        case "r": role = .recv
        default: return nil
        }
        return ShareLink(room: room, key: key, hostRole: role)
    }

    /// # 뒤에 붙는 부분(웹의 linkFragment)
    public var fragment: String { "r=\(room)&k=\(key)&h=\(hostRole == .send ? "s" : "r")" }

    /// 화면에 보여 줄 짧은 방 표시(열쇠는 보이지 않는다)
    public var shortRoom: String { String(room.prefix(4)) }

    static func valid(_ s: String, min: Int, max: Int) -> Bool {
        guard s.count >= min, s.count <= max else { return false }
        // [A-Za-z0-9_-] 만
        return s.unicodeScalars.allSatisfy { c in
            let v = c.value
            return (65...90).contains(v) || (97...122).contains(v) || (48...57).contains(v) || v == 95 || v == 45
        }
    }

    private static func decode(_ s: Substring) -> String {
        let plus = s.replacingOccurrences(of: "+", with: " ")
        return plus.removingPercentEncoding ?? plus
    }
}
