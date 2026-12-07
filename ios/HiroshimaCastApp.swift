import SwiftUI
import LocalAuthentication
import WebKit

@main
struct HiroshimaCastApp: App {
    var body: some Scene {
        WindowGroup { AuthenticationGate() }
    }
}

struct AuthenticationGate: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var authenticated = false
    @State private var authenticating = false
    @State private var message = "Face IDで本人確認します"

    private let galleryURL = URL(string: "https://hiroshima-cast-portal.onrender.com/switcher/")!

    var body: some View {
        ZStack {
            Color(red: 0.04, green: 0.09, blue: 0.07).ignoresSafeArea()
            if authenticated {
                CastWebView(url: galleryURL)
                    .ignoresSafeArea()
            } else {
                VStack(spacing: 18) {
                    Image(systemName: "faceid").font(.system(size: 54))
                    Text("広島キャスト").font(.title2.bold())
                    Text(message).font(.callout).multilineTextAlignment(.center)
                    Button(authenticating ? "認証中…" : "Face IDでロック解除") {
                        authenticate()
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0.45, green: 0.78, blue: 0.59))
                    .disabled(authenticating)
                }
                .foregroundStyle(.white)
                .padding(28)
            }
        }
        .onAppear { authenticate() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background || phase == .inactive {
                authenticated = false
            } else if phase == .active {
                authenticate()
            }
        }
    }

    private func authenticate() {
        guard !authenticating && !authenticated else { return }
        authenticating = true
        let context = LAContext()
        context.localizedCancelTitle = "キャンセル"
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            authenticating = false
            message = "Face IDまたは端末パスコードを利用できません。設定を確認してください。"
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication,
                               localizedReason: "広島キャストを開くために本人確認します") { success, authError in
            DispatchQueue.main.async {
                authenticating = false
                if success {
                    message = "認証しました"
                    authenticated = true
                } else {
                    message = authError?.localizedDescription ?? "認証できませんでした。もう一度お試しください。"
                }
            }
        }
    }
}

struct CastWebView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.userContentController.add(ReadyHandler(), name: "faceIDReady")
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.load(URLRequest(url: url, cachePolicy: .useProtocolCachePolicy))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    private final class ReadyHandler: NSObject, WKScriptMessageHandler {
        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage) {}
    }
}
