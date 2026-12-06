import Foundation
import Network
import ShareviewCore
import UIKit

/// 앱 화면의 상태: 찍은 모니터 QR, 방송 확장이 알려 주는 지금 상태
final class AppModel: ObservableObject {
    @Published private(set) var link: ShareLink?
    @Published private(set) var status: SharedStatus?
    /// 화면 위쪽에 잠깐 보여 줄 안내(잘못된 QR 등)
    @Published var notice: String?

    let store = SharedStore.fromBundle()
    /// App Group 이 제대로 설정되었나(아니면 방송 확장이 QR 을 읽지 못한다)
    let groupReady: Bool
    /// 화면 기록 목록에서 고를 방송 확장(앱 번들 ID + .Broadcast)
    let extensionId = (Bundle.main.bundleIdentifier ?? "") + ".Broadcast"

    private var timer: Timer?
    private let localNetwork = LocalNetworkPermission()

    init() {
        groupReady = store.isShared
        link = store.link
        status = store.status
        // 방송 확장은 다른 프로세스라 1초마다 상태를 읽어 온다
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.refresh() }
        if link != nil { localNetwork.request() }
    }

    func refresh() {
        let s = store.status
        if s != status { status = s }
    }

    /// 찍은 QR · 붙여넣은 링크 · 앱 주소를 받는다. Shareview 모니터 QR 이면 true
    @discardableResult
    func accept(_ text: String) -> Bool {
        guard let l = ShareLink.parse(text) else {
            notice = "Shareview QR이 아니에요. 받는 기기의 Shareview 화면에 나온 QR을 찍어 주세요"
            return false
        }
        guard l.hostRole == .recv else {
            notice = "이 QR은 화면을 ‘보내는’ 쪽 QR이에요. 받을 기기에서 ‘이 기기를 모니터로’를 눌러 나온 QR을 찍어 주세요"
            return false
        }
        store.link = l
        link = l
        notice = nil
        localNetwork.request() // 같은 Wi-Fi 의 모니터와 바로 잇도록 '로컬 네트워크' 허용을 미리 받는다
        return true
    }

    func pasteLink() {
        guard let text = UIPasteboard.general.string, !text.isEmpty else {
            notice = "복사된 링크가 없어요. 모니터 화면에서 ‘링크 복사’를 눌러 보내 주세요"
            return
        }
        accept(text)
    }

    func forget() {
        store.link = nil
        link = nil
    }
}

/// iOS 의 '로컬 네트워크' 허용 창을 앱에서 미리 띄운다(방송 중에는 창이 뜨지 않을 수 있어서)
final class LocalNetworkPermission {
    private var browser: NWBrowser?

    func request() {
        guard browser == nil else { return }
        let params = NWParameters()
        params.includePeerToPeer = true
        let b = NWBrowser(for: .bonjour(type: "_shareview._tcp", domain: nil), using: params)
        b.stateUpdateHandler = { _ in }
        b.browseResultsChangedHandler = { _, _ in }
        b.start(queue: .main)
        browser = b
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            self?.browser?.cancel()
            self?.browser = nil
        }
    }
}
