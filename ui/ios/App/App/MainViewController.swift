import Capacitor

/// Exists for exactly one reason: registering plugins that live directly in the App target rather
/// than shipping as their own Capacitor package/framework. Capacitor's CAPBridgedPlugin
/// auto-discovery reliably finds plugins that ship as separate packages (GoogleSignIn, Browser,
/// Preferences below all work that way) — it does NOT reliably find a plugin that's just a loose
/// .swift file compiled directly into the App target, which is what both BroBackgroundPlugin and
/// WakeWordPlugin are, despite both of their own doc comments claiming otherwise. Symptom without
/// this: every call to either plugin from app.js rejects with {"code":"UNIMPLEMENTED"} even though
/// the classes are genuinely compiled into the binary — Capacitor's bridge just never registers
/// them as callable.
///
/// Wired in from SceneDelegate.swift, which builds the root view controller directly in code
/// (not via Main.storyboard) — so this is instantiated there instead of pointing the storyboard
/// at it. capacitorDidLoad() is Capacitor's designated hook for registering additional plugin
/// instances before the WebView starts loading JS.
class MainViewController: CAPBridgeViewController {
  override func capacitorDidLoad() {
    bridge?.registerPluginInstance(BroBackgroundPlugin())
    bridge?.registerPluginInstance(WakeWordPlugin())
    bridge?.registerPluginInstance(CardVaultPlugin())
  }
}
