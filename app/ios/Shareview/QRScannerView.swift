import AVFoundation
import SwiftUI
import UIKit

/// 카메라로 QR 을 찍는다. onCode 가 true 를 돌려주면(Shareview QR) 멈추고, 아니면 계속 찾는다.
struct QRScannerView: UIViewControllerRepresentable {
    var onCode: (String) -> Bool
    var onError: (String) -> Void

    func makeUIViewController(context: Context) -> ScannerController {
        let c = ScannerController()
        c.onCode = onCode
        c.onError = onError
        return c
    }

    func updateUIViewController(_ controller: ScannerController, context: Context) {}
}

final class ScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Bool)?
    var onError: ((String) -> Void)?

    private let session = AVCaptureSession()
    private var preview: AVCaptureVideoPreviewLayer?
    private var done = false
    private var lastRejected = ""

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let denied = "카메라를 쓸 수 없어요. 설정 → Shareview → 카메라를 켜 주세요. 또는 ‘링크 붙여넣기’를 쓰세요"
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            setUp()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { ok in
                DispatchQueue.main.async { [weak self] in
                    if ok { self?.setUp() } else { self?.onError?(denied) }
                }
            }
        default:
            onError?(denied)
        }
    }

    private func setUp() {
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            onError?("카메라를 열 수 없어요. ‘링크 붙여넣기’를 써 주세요")
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        guard session.canAddOutput(output) else {
            onError?("카메라를 열 수 없어요. ‘링크 붙여넣기’를 써 주세요")
            return
        }
        session.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: .main)
        output.metadataObjectTypes = [.qr]
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        preview = layer
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { s.startRunning() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let s = session
        DispatchQueue.global(qos: .userInitiated).async { if s.isRunning { s.stopRunning() } }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard !done else { return }
        let codes = metadataObjects.compactMap { ($0 as? AVMetadataMachineReadableCodeObject)?.stringValue }
        guard let code = codes.first, code != lastRejected else { return }
        if onCode?(code) == true {
            done = true
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            let s = session
            DispatchQueue.global(qos: .userInitiated).async { s.stopRunning() }
        } else {
            lastRejected = code // 같은 QR 로 안내를 되풀이하지 않는다
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        }
    }
}
