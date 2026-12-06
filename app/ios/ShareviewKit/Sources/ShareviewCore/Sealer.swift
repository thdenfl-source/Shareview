import CryptoKit
import Foundation

/// 방 열쇠로 글을 봉한다 — 웹(relay.js makeSealer)과 같은 형식
///   "e" + base64url( iv(12바이트) ‖ 암호문 ‖ 태그(16바이트) ),  AES-GCM, 열쇠 16바이트(AES-128)
/// CryptoKit 의 SealedBox.combined 가 바로 nonce ‖ 암호문 ‖ 태그 라서 WebCrypto 와 그대로 맞는다.
public struct Sealer {
    private let key: SymmetricKey

    /// keyB64: QR 링크의 k(22글자 base64url)
    public init?(keyB64: String) {
        guard let raw = Base64URL.decode(keyB64), raw.count == 16 else { return nil }
        key = SymmetricKey(data: raw)
    }

    public func seal(_ plaintext: Data) throws -> String {
        let box = try AES.GCM.seal(plaintext, using: key) // 무작위 12바이트 nonce
        guard let all = box.combined else { throw CryptoKitError.incorrectParameterSize }
        return "e" + Base64URL.encode(all)
    }

    /// 열쇠가 다르거나 암호화되지 않은 글이면 nil (공개 중계에서는 평문을 받지 않는다)
    public func open(_ text: String) -> Data? {
        guard text.first == "e", let all = Base64URL.decode(text.dropFirst()), all.count >= 28 else { return nil }
        guard let box = try? AES.GCM.SealedBox(combined: all) else { return nil }
        return try? AES.GCM.open(box, using: key)
    }

    /// JSON 글 → 봉한 글
    public func seal(json object: [String: Any]) throws -> String {
        try seal(JSONSerialization.data(withJSONObject: object))
    }

    /// 봉한 글 → JSON 글(객체가 아니면 nil)
    public func openJSON(_ text: String) -> [String: Any]? {
        guard let data = open(text) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}
