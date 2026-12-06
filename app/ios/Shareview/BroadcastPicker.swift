import ReplayKit
import SwiftUI
import UIKit

/// iOS 의 '화면 기록' 고르기 창(RPSystemBroadcastPickerView)을 우리 버튼으로 연다
final class BroadcastPickerHolder {
    fileprivate weak var picker: RPSystemBroadcastPickerView?

    /// 고르기 창 안의 버튼을 대신 누른다
    func open() {
        guard let picker, let button = BroadcastPickerHolder.findButton(in: picker) else { return }
        button.sendActions(for: .allTouchEvents)
    }

    private static func findButton(in view: UIView) -> UIButton? {
        if let b = view as? UIButton { return b }
        for v in view.subviews {
            if let b = findButton(in: v) { return b }
        }
        return nil
    }
}

/// 화면에는 거의 보이지 않게 두고(버튼은 우리가 그린다), 고르기 창을 열 때만 쓴다
struct BroadcastPicker: UIViewRepresentable {
    let extensionId: String
    let holder: BroadcastPickerHolder

    func makeUIView(context: Context) -> RPSystemBroadcastPickerView {
        let v = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
        v.preferredExtension = extensionId // 목록에서 Shareview 를 미리 골라 둔다
        v.showsMicrophoneButton = false
        holder.picker = v
        return v
    }

    func updateUIView(_ view: RPSystemBroadcastPickerView, context: Context) {
        view.preferredExtension = extensionId
        holder.picker = view
    }
}
