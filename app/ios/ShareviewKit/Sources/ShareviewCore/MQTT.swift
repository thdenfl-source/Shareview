import Foundation

/// MQTT 3.1.1 (QoS 0) 패킷 — 웹(relay.js 의 mq)과 같은 아주 작은 부분만
public enum MQTT {
    public enum Packet: Equatable {
        case connack
        case suback
        case publish(topic: String, text: String)
        case other(UInt8)
    }

    static func str(_ s: String) -> [UInt8] {
        let b = Array(s.utf8)
        return [UInt8((b.count >> 8) & 255), UInt8(b.count & 255)] + b
    }

    static func remainingLength(_ value: Int) -> [UInt8] {
        var n = value
        var out: [UInt8] = []
        repeat {
            var d = UInt8(n % 128)
            n /= 128
            if n > 0 { d |= 128 }
            out.append(d)
        } while n > 0
        return out
    }

    static func packet(_ type: UInt8, _ body: [UInt8]) -> Data {
        Data([type] + remainingLength(body.count) + body)
    }

    /// CONNECT: 프로토콜 4(3.1.1), clean session, keepalive 60초
    public static func connect(clientId: String) -> Data {
        packet(0x10, str("MQTT") + [4, 0x02, 0, 60] + str(clientId))
    }

    /// SUBSCRIBE: 패킷 번호 1, QoS 0
    public static func subscribe(topic: String) -> Data {
        packet(0x82, [0, 1] + str(topic) + [0])
    }

    /// PUBLISH: QoS 0
    public static func publish(topic: String, text: String) -> Data {
        packet(0x30, str(topic) + Array(text.utf8))
    }

    public static let ping = Data([0xc0, 0])

    /// 받은 바이트를 모아 패킷으로 나눈다. 덜 온 조각은 다음 번까지 둔다.
    public struct Parser {
        private var buf: [UInt8] = []

        public init() {}

        public mutating func feed(_ data: Data) -> [Packet] {
            buf.append(contentsOf: data)
            var out: [Packet] = []
            var i = 0
            parsing: while i + 2 <= buf.count {
                var mul = 1
                var n = 0
                var j = i + 1
                while true {
                    if j >= buf.count { break parsing } // 길이 바이트가 아직 덜 왔다
                    let d = buf[j]
                    j += 1
                    n += Int(d & 127) * mul
                    mul *= 128
                    if d & 128 == 0 { break }
                    if mul >= 128 * 128 * 128 * 128 { buf.removeAll(); return out } // 길이는 4바이트까지 — 잘못된 글
                }
                if j + n > buf.count { break }
                let type = buf[i] & 0xf0
                let body = buf[j..<(j + n)]
                switch type {
                case 0x20: out.append(.connack)
                case 0x90: out.append(.suback)
                case 0x30:
                    if body.count >= 2 {
                        let s = body.startIndex
                        let tl = Int(body[s]) << 8 | Int(body[s + 1])
                        if body.count >= 2 + tl {
                            let topic = String(decoding: body[(s + 2)..<(s + 2 + tl)], as: UTF8.self)
                            let text = String(decoding: body[(s + 2 + tl)...], as: UTF8.self)
                            out.append(.publish(topic: topic, text: text))
                        }
                    }
                default: out.append(.other(type))
                }
                i = j + n
            }
            if i > 0 { buf.removeFirst(i) }
            return out
        }
    }
}
