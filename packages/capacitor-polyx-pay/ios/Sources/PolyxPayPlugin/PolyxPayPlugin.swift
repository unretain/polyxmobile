import Foundation
import Capacitor
import UIKit
import WebKit

/// Opens a Polyx checkout page in an in-app sheet.
///
/// WebKit turns Apple Pay off in any web view that has injected scripts, and the
/// Capacitor web view injects its bridge. The sheet's web view is a plain one (no
/// user scripts, no evaluateJavaScript), so Apple Pay works inside it while the
/// user never leaves the app. The page tells the sheet it is finished by navigating
/// to /pay/done?ok=1 (paid) or /pay/done?ok=0 (closed).
@objc(PolyxPayPlugin)
public class PolyxPayPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "PolyxPayPlugin"
    public let jsName = "PolyxPay"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]

    private var sheet: PolyxPayViewController?

    @objc func open(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw), url.scheme == "https", let host = url.host else {
            call.reject("A https url is required.")
            return
        }
        DispatchQueue.main.async {
            // Only ever load our own site's checkout page in the sheet.
            guard let appHost = self.bridge?.webView?.url?.host, appHost == host else {
                call.reject("The checkout url must be on the app's own site.")
                return
            }
            guard let presenter = self.bridge?.viewController else {
                call.reject("No view to present from.")
                return
            }
            if self.sheet != nil {
                call.reject("Checkout is already open.")
                return
            }
            let vc = PolyxPayViewController(url: url, allowedHost: host) { [weak self] completed in
                self?.sheet = nil
                call.resolve(["completed": completed])
            }
            vc.modalPresentationStyle = .pageSheet
            if let sheet = vc.sheetPresentationController {
                sheet.detents = [.large()]
                sheet.prefersGrabberVisible = true
                sheet.preferredCornerRadius = 24
            }
            vc.presentationController?.delegate = vc
            self.sheet = vc
            presenter.present(vc, animated: true)
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            self.sheet?.finish(false)
            call.resolve()
        }
    }
}

final class PolyxPayViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, UIAdaptivePresentationControllerDelegate {
    private let url: URL
    private let allowedHost: String
    private var onFinish: ((Bool) -> Void)?
    private var webView: WKWebView?
    private var popup: UIView?

    private static let background = UIColor(red: 10 / 255, green: 10 / 255, blue: 10 / 255, alpha: 1)

    init(url: URL, allowedHost: String, onFinish: @escaping (Bool) -> Void) {
        self.url = url
        self.allowedHost = allowedHost
        self.onFinish = onFinish
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.background

        // A plain configuration on purpose: nothing injected, so Apple Pay stays allowed.
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        let wv = WKWebView(frame: view.bounds, configuration: config)
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.isOpaque = false
        wv.backgroundColor = Self.background
        wv.scrollView.backgroundColor = Self.background
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.navigationDelegate = self
        wv.uiDelegate = self
        view.addSubview(wv)
        webView = wv
        wv.load(URLRequest(url: url))
    }

    func finish(_ completed: Bool) {
        guard let done = onFinish else { return }
        onFinish = nil
        if presentingViewController != nil {
            dismiss(animated: true) { done(completed) }
        } else {
            done(completed)
        }
    }

    // Swiped down.
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard let done = onFinish else { return }
        onFinish = nil
        done(false)
    }

    // MARK: Navigation

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        let scheme = target.scheme?.lowercased() ?? ""
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true

        if isMainFrame && webView === self.webView && target.host == allowedHost && target.path == "/pay/done" {
            let ok = URLComponents(url: target, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "ok" })?.value == "1"
            decisionHandler(.cancel)
            finish(ok)
            return
        }
        // tel:, mailto:, bank app links and the like go to the system.
        if !["https", "http", "about", "blob", "data"].contains(scheme) {
            UIApplication.shared.open(target)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    // window.open / target=_blank (bank 3-D Secure, terms links): show it over the
    // checkout in the same sheet, with a Done button, so the checkout keeps its state.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        closePopup()
        let container = UIView(frame: view.bounds)
        container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.backgroundColor = Self.background

        let bar = UIView()
        bar.translatesAutoresizingMaskIntoConstraints = false
        bar.backgroundColor = Self.background
        let done = UIButton(type: .system)
        done.translatesAutoresizingMaskIntoConstraints = false
        done.setTitle("Done", for: .normal)
        done.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold)
        done.tintColor = UIColor(red: 212 / 255, green: 120 / 255, blue: 90 / 255, alpha: 1)
        done.addTarget(self, action: #selector(closePopup), for: .touchUpInside)
        bar.addSubview(done)

        let child = WKWebView(frame: .zero, configuration: configuration)
        child.translatesAutoresizingMaskIntoConstraints = false
        child.navigationDelegate = self
        child.uiDelegate = self

        container.addSubview(bar)
        container.addSubview(child)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: container.topAnchor, constant: 12),
            bar.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            bar.heightAnchor.constraint(equalToConstant: 44),
            done.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -16),
            done.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
            child.topAnchor.constraint(equalTo: bar.bottomAnchor),
            child.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            child.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            child.bottomAnchor.constraint(equalTo: container.bottomAnchor)
        ])
        view.addSubview(container)
        popup = container
        return child
    }

    func webViewDidClose(_ webView: WKWebView) {
        if webView !== self.webView { closePopup() }
    }

    @objc private func closePopup() {
        popup?.removeFromSuperview()
        popup = nil
    }

    // Identity checks may ask for the camera; WebKit then shows the system prompt.
    @available(iOS 15.0, *)
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.prompt)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }
}
