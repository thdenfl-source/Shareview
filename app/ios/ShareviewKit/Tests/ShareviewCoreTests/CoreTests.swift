import XCTest
@testable import ShareviewCore

/// 웹(public/relay.js)과 똑같이 말하는지 — 아래 값들은 Node.js(WebCrypto 와 같은 AES-GCM)와 relay.js 의 mq 로 만든 것
final class CoreTests: XCTestCase {
    // MARK: 링크

    func testParseFullLink() throws {
        let link = try XCTUnwrap(ShareLink.parse("https://thdenfl-source.github.io/Shareview/#r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=r"))
        XCTAssertEqual(link.room, "Abc_def-1234")
        XCTAssertEqual(link.key, "AAECAwQFBgcICQoLDA0ODw")
        XCTAssertEqual(link.hostRole, .recv)
        XCTAssertEqual(link.fragment, "r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=r")
    }

    func testParseOtherForms() {
        XCTAssertEqual(ShareLink.parse("  r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=s\n")?.hostRole, .send)
        XCTAssertEqual(ShareLink.parse("shareview://open#r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=r")?.room, "Abc_def-1234")
        XCTAssertEqual(ShareLink.parse("shareview://open?r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=r")?.room, "Abc_def-1234")
        XCTAssertEqual(ShareLink.parse("http://192.168.0.5:8080/#r=Abc_def-1234&h=r&k=AAECAwQFBgcICQoLDA0ODw")?.key, "AAECAwQFBgcICQoLDA0ODw")
    }

    func testRejectBadLinks() {
        XCTAssertNil(ShareLink.parse("https://example.com/"))
        XCTAssertNil(ShareLink.parse("#r=short&k=AAECAwQFBgcICQoLDA0ODw&h=r")) // 방 이름이 짧다
        XCTAssertNil(ShareLink.parse("#r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0OD&h=r")) // 열쇠가 21글자
        XCTAssertNil(ShareLink.parse("#r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=x"))
        XCTAssertNil(ShareLink.parse("#r=Abc def-1234&k=AAECAwQFBgcICQoLDA0ODw&h=r")) // 허용하지 않는 글자
        XCTAssertNil(ShareLink.parse("#r=Abc_def-1234&k=AAECAwQFBgcICQoLDA0ODw"))
    }

    // MARK: 암호

    func testOpensWebSealedText() throws {
        let sealer = try XCTUnwrap(Sealer(keyB64: "AAECAwQFBgcICQoLDA0ODw"))
        let sealed = "eoKGio6Slpqeoqaqr0aRMmUSrRG_mG9ptIzCcQjzMGSridV7LQHYW8yvn5MS4j2ddboiJAV3kwC4ff-JPEbjH1RNsFUCgGqykx18mBYhLguBYVL3gtjG1kBFmFtQl3QUDTtO4lTM3C1WIQi4tdYxPLgJX64o1WZIIUF0Rd75RWk4xAcp0_XFbOA"
        let m = try XCTUnwrap(sealer.openJSON(sealed))
        XCTAssertEqual(m["t"] as? String, "welcome")
        XCTAssertEqual(m["label"] as? String, "갤럭시 탭")
        XCTAssertEqual(m["f"] as? String, "HOSTid_-1234")
        XCTAssertEqual(m["n"] as? String, "xyz123")
    }

    func testSealRoundTripAndRejects() throws {
        let sealer = try XCTUnwrap(Sealer(keyB64: "AAECAwQFBgcICQoLDA0ODw"))
        let text = try sealer.seal(json: ["t": "hello", "role": "send", "label": "iPhone", "re": 1])
        XCTAssertTrue(text.hasPrefix("e"))
        XCTAssertFalse(text.contains("+") || text.contains("/") || text.contains("="))
        let back = try XCTUnwrap(sealer.openJSON(text))
        XCTAssertEqual(back["label"] as? String, "iPhone")
        XCTAssertEqual(back["re"] as? Int, 1)
        // 같은 글도 매번 다르게 봉한다(무작위 iv)
        XCTAssertNotEqual(text, try sealer.seal(json: ["t": "hello", "role": "send", "label": "iPhone", "re": 1]))
        // 다른 열쇠 · 평문 · 망가진 글은 받지 않는다
        let other = try XCTUnwrap(Sealer(keyB64: "AQECAwQFBgcICQoLDA0ODw"))
        XCTAssertNil(other.openJSON(text))
        XCTAssertNil(sealer.openJSON("p{\"t\":\"hello\"}"))
        XCTAssertNil(sealer.openJSON("e" + String(text.dropFirst().dropLast(3))))
        XCTAssertNil(Sealer(keyB64: "AAECAwQFBgcICQoLDA0O")) // 열쇠 길이가 다름
    }

    // MARK: MQTT

    func testMqttPackets() {
        XCTAssertEqual([UInt8](MQTT.connect(clientId: "svABCDEFGH")),
                       [16, 22, 0, 4, 77, 81, 84, 84, 4, 2, 0, 60, 0, 10, 115, 118, 65, 66, 67, 68, 69, 70, 71, 72])
        XCTAssertEqual([UInt8](MQTT.subscribe(topic: "shareview/v1/room12345678")),
                       [130, 30, 0, 1, 0, 25, 115, 104, 97, 114, 101, 118, 105, 101, 119, 47, 118, 49, 47, 114, 111, 111, 109, 49, 50, 51, 52, 53, 54, 55, 56, 0])
        let long = MQTT.publish(topic: "t/1", text: String(repeating: "x", count: 300))
        XCTAssertEqual(long.count, 308)
        XCTAssertEqual([UInt8](long.prefix(8)), [48, 177, 2, 0, 3, 116, 47, 49]) // 길이 305 = 두 바이트
    }

    func testMqttParserSplitsAndJoins() {
        var p = MQTT.Parser()
        let a = MQTT.publish(topic: "shareview/v1/r", text: "e안녕")
        let b = MQTT.publish(topic: "shareview/v1/r", text: String(repeating: "y", count: 1000))
        var all = Data([0x20, 2, 0, 0]) // CONNACK
        all.append(Data([0x90, 3, 0, 1, 0])) // SUBACK
        all.append(a)
        all.append(b)
        all.append(Data([0xd0, 0])) // PINGRESP
        var got: [MQTT.Packet] = []
        // 아무 데서나 잘려 와도 같은 패킷이 나와야 한다
        var i = 0
        let cuts = [1, 3, 7, 2, 50, 5, 600, 1, 9999]
        for n in cuts where i < all.count {
            let end = min(all.count, i + n)
            got += p.feed(all.subdata(in: i..<end))
            i = end
        }
        XCTAssertEqual(got, [
            .connack,
            .suback,
            .publish(topic: "shareview/v1/r", text: "e안녕"),
            .publish(topic: "shareview/v1/r", text: String(repeating: "y", count: 1000)),
            .other(0xd0),
        ])
    }

    // MARK: 기타

    func testBase64URLAndIds() throws {
        let raw = Data([0xfb, 0xff, 0xfe, 0x00, 0x01])
        let s = Base64URL.encode(raw)
        XCTAssertEqual(s, "-__-AAE")
        XCTAssertEqual(Base64URL.decode(s), raw)
        XCTAssertEqual(randomId(9).count, 12)
        XCTAssertEqual(randomId(6).count, 8)
        XCTAssertNotEqual(randomId(9), randomId(9))
    }

    func testStoreKeepsDeviceIdPerRoom() throws {
        let store = SharedStore(groupId: nil)
        let a = try XCTUnwrap(ShareLink.parse("#r=RoomAAAAAAAA&k=AAECAwQFBgcICQoLDA0ODw&h=r"))
        let b = try XCTUnwrap(ShareLink.parse("#r=RoomBBBBBBBB&k=AAECAwQFBgcICQoLDA0ODw&h=r"))
        let first = store.deviceId(for: a)
        let again = store.deviceId(for: a)
        XCTAssertEqual(first.id, again.id)
        XCTAssertTrue(again.resume)
        let other = store.deviceId(for: b)
        XCTAssertNotEqual(other.id, first.id)
        XCTAssertFalse(other.resume)
        store.link = a
        XCTAssertEqual(store.link, a)
        store.status = SharedStatus(state: .live, text: "모니터로 보내는 중")
        XCTAssertEqual(store.status?.state, .live)
        XCTAssertTrue(store.status?.isActive ?? false)
    }
}
