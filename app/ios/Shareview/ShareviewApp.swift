import SwiftUI

@main
struct ShareviewApp: App {
    @StateObject private var model = AppModel()

    var body: some Scene {
        WindowGroup {
            ContentView()
                .environmentObject(model)
                // 웹 페이지의 '앱으로 열기'(shareview://open#r=…&k=…&h=r)
                .onOpenURL { url in model.accept(url.absoluteString) }
        }
    }
}
