import ShareviewCore
import SwiftUI

struct ContentView: View {
    @EnvironmentObject private var model: AppModel
    @State private var scanning = false
    @State private var scanError: String?
    private let picker = BroadcastPickerHolder()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if !model.groupReady { groupWarning }
                if let notice = model.notice { noticeCard(notice) }
                stepScan
                stepBroadcast
                statusCard
                tips
            }
            .padding(20)
        }
        .background(Color(.systemGroupedBackground).ignoresSafeArea())
        .sheet(isPresented: $scanning) { scannerSheet }
    }

    // MARK: - 머리말

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Shareview")
                .font(.largeTitle.bold())
            Text("아이폰 화면을 그대로 모니터로 보내요.\n홈 화면이나 다른 앱으로 가도 계속 보내져요.")
                .font(.subheadline)
                .foregroundColor(.secondary)
        }
    }

    private var groupWarning: some View {
        card {
            Label("설정이 덜 됐어요", systemImage: "exclamationmark.triangle.fill")
                .font(.headline)
                .foregroundColor(.orange)
            Text("앱과 화면 보내기 기능이 정보를 나눠 쓰는 ‘App Group’이 켜져 있지 않아요. Xcode에서 두 대상(Shareview · Broadcast) 모두 Signing & Capabilities의 App Groups가 켜져 있는지 확인해 주세요. (안내서 app/ios/README.md)")
                .font(.footnote)
        }
    }

    private func noticeCard(_ text: String) -> some View {
        card {
            HStack(alignment: .top) {
                Image(systemName: "info.circle.fill").foregroundColor(.orange)
                Text(text).font(.subheadline)
                Spacer(minLength: 0)
                Button {
                    model.notice = nil
                } label: {
                    Image(systemName: "xmark").foregroundColor(.secondary)
                }
                .accessibilityLabel("닫기")
            }
        }
    }

    // MARK: - ① 모니터 QR

    private var stepScan: some View {
        card {
            Text("① 받을 기기의 QR 찍기").font(.headline)
            if let link = model.link {
                Label("연결할 모니터를 찾았어요 (방 \(link.shortRoom)…)", systemImage: "checkmark.circle.fill")
                    .foregroundColor(.green)
                    .font(.subheadline.weight(.semibold))
                HStack {
                    Button {
                        scanError = nil
                        scanning = true
                    } label: {
                        Label("다른 QR 찍기", systemImage: "qrcode.viewfinder")
                    }
                    .buttonStyle(.bordered)
                    Button(role: .destructive) {
                        model.forget()
                    } label: {
                        Text("지우기")
                    }
                    .buttonStyle(.bordered)
                }
            } else {
                Text("받을 기기(PC·태블릿·다른 휴대폰)에서 Shareview 사이트를 열고 ‘이 기기를 모니터로’를 누르면 QR이 나와요.")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                HStack {
                    Button {
                        scanError = nil
                        scanning = true
                    } label: {
                        Label("QR 찍기", systemImage: "qrcode.viewfinder")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    Button {
                        model.pasteLink()
                    } label: {
                        Label("링크 붙여넣기", systemImage: "doc.on.clipboard")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                }
            }
        }
    }

    // MARK: - ② 화면 보내기

    private var stepBroadcast: some View {
        card {
            Text("② 화면 보내기 시작").font(.headline)
            ZStack {
                // iOS 의 화면 기록 고르기 창. 우리 버튼이 대신 눌러 준다.
                BroadcastPicker(extensionId: model.extensionId, holder: picker)
                    .frame(width: 44, height: 44)
                    .opacity(0.011)
                Button {
                    picker.open()
                } label: {
                    Label(isSending ? "보내는 중 · 멈추려면 누르기" : "화면 보내기 시작", systemImage: isSending ? "stop.circle.fill" : "record.circle")
                        .font(.title3.bold())
                        .frame(maxWidth: .infinity, minHeight: 56)
                }
                .buttonStyle(.borderedProminent)
                .tint(isSending ? Color.red : Color.accentColor)
                .disabled(model.link == nil && !isSending)
            }
            Text(model.link == nil
                 ? "먼저 ①에서 받을 기기의 QR을 찍어 주세요."
                 : "목록에서 ‘Shareview’가 골라진 것을 확인하고 ‘방송 시작’을 누르세요. 3초 뒤부터 아이폰 화면 전체가 보내져요.")
                .font(.footnote)
                .foregroundColor(.secondary)
        }
    }

    private var isSending: Bool { model.status?.isActive ?? false }

    // MARK: - 지금 상태

    @ViewBuilder
    private var statusCard: some View {
        if let s = model.status, s.isActive || Date().timeIntervalSince(s.at) < 600 {
            card {
                HStack(spacing: 10) {
                    Circle().fill(color(for: s)).frame(width: 12, height: 12)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title(for: s)).font(.subheadline.weight(.semibold))
                        if s.text != title(for: s) {
                            Text(s.text).font(.footnote).foregroundColor(.secondary)
                        }
                    }
                }
            }
        }
    }

    private func title(for s: SharedStatus) -> String {
        if !s.isActive && s.state != .failed { return "보내고 있지 않아요" }
        switch s.state {
        case .starting: return "중계 서버에 연결하는 중…"
        case .waiting: return "모니터를 찾는 중…"
        case .connecting: return "모니터와 연결하는 중…"
        case .live: return "모니터로 보내는 중"
        case .reconnecting: return "모니터와 다시 연결하는 중…"
        case .paused: return "잠시 멈췄어요"
        case .stopped: return "보내기를 마쳤어요"
        case .failed: return "보내기가 멈췄어요"
        }
    }

    private func color(for s: SharedStatus) -> Color {
        if !s.isActive { return s.state == .failed ? .red : .gray }
        switch s.state {
        case .live: return .green
        case .reconnecting, .paused: return .orange
        case .failed: return .red
        default: return .blue
        }
    }

    // MARK: - 도움말

    private var tips: some View {
        card {
            Text("알아 두면 좋아요").font(.headline)
            tip("stop.circle", "끝내려면: 화면 왼쪽 위 빨간 표시(또는 제어 센터의 화면 기록 버튼)를 누르고 ‘중지’.")
            tip("record.circle", "앱을 열지 않고 시작하기: 제어 센터의 화면 기록 버튼을 길게 누르고 ‘Shareview’를 고르세요. 마지막에 찍은 QR의 모니터로 보내요.")
            tip("bell.slash", "알림 내용도 함께 보여요. 보내는 동안에는 집중 모드(방해 금지)를 켜 두면 좋아요.")
            tip("wifi", "같은 Wi-Fi(또는 핫스팟)에 있으면 더 빠르고 모바일 데이터를 거의 쓰지 않아요.")
        }
    }

    private func tip(_ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundColor(.accentColor).frame(width: 22)
            Text(text).font(.footnote)
        }
    }

    // MARK: - QR 찍기 창

    private var scannerSheet: some View {
        ZStack(alignment: .bottom) {
            QRScannerView(
                onCode: { code in
                    let ok = model.accept(code)
                    if ok { scanning = false } else { scanError = model.notice }
                    return ok
                },
                onError: { message in scanError = message }
            )
            .ignoresSafeArea()
            VStack(spacing: 12) {
                Text(scanError ?? "받을 기기 화면의 QR을 네모 안에 비춰 주세요")
                    .font(.subheadline)
                    .multilineTextAlignment(.center)
                    .foregroundColor(.white)
                    .padding(12)
                    .background(Color.black.opacity(0.6))
                    .cornerRadius(12)
                Button("닫기") { scanning = false }
                    .buttonStyle(.borderedProminent)
            }
            .padding(24)
        }
    }

    private func card<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10, content: content)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(Color(.secondarySystemGroupedBackground))
            .cornerRadius(14)
    }
}
