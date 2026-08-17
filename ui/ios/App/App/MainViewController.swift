import Capacitor

/// Exists for exactly one reason: registering BroBackgroundPlugin. Capacitor's auto-discovery via
/// CAPBridgedPlugin conformance (see BroBackgroundPlugin.swift's doc comment) reliably finds
/// plugins that ship as their own Capacitor package/framework (GoogleSignIn, Browser,
/// Preferences below all work that way) — it does NOT reliably find a plugin that's just a loose
/// .swift file compiled directly into the App target itself, which is what BroBackgroundPlugin
/// is. Symptom without this file: every BroBackground.* call from app.js rejects with
/// {"code":"UNIMPLEMENTED"} even though the class is genuinely compiled into the binary (verified
/// directly — `strings` on the built dylib shows BroBackgroundPlugin's symbols) — Capacitor's
/// bridge just never registers it as a callable plugin.
///
/// Wired in by pointing Main.storyboard's root view controller's customClass at this instead of
/// Capacitor's default CAPBridgeViewController (was previously the bare default — see git
/// history). capacitorDidLoad() is Capacitor's designated hook for registering additional plugin
/// instances before the WebView starts loading JS.
class MainViewController: CAPBridgeViewController {
  override func capacitorDidLoad() {
    bridge?.registerPluginInstance(BroBackgroundPlugin())
  }
}
