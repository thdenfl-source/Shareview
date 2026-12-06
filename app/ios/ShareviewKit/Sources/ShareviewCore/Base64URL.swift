import Foundation

/// 웹(relay.js)의 b64u / unb64u 와 같은 base64url(끝의 = 없음)
public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode<S: StringProtocol>(_ text: S) -> Data? {
        var s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        let rest = s.count % 4
        if rest == 1 { return nil }
        if rest > 0 { s += String(repeating: "=", count: 4 - rest) }
        return Data(base64Encoded: s)
    }
}

/// 웹의 randomId(bytes) 와 같다: 무작위 바이트를 base64url 로(9바이트 → 12글자)
public func randomId(_ bytes: Int) -> String {
    var g = SystemRandomNumberGenerator()
    return Base64URL.encode(Data((0..<bytes).map { _ in UInt8.random(in: 0...255, using: &g) }))
}
