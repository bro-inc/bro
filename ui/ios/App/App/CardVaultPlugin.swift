import Foundation
import Capacitor
import Security
import LocalAuthentication
import CryptoKit

/// Direct Swift counterpart of CardVaultPlugin.kt (Android) — see that file's header for the full
/// "why this exists" reasoning (replaces phone.js/wallet.js's old server-side card custody
/// entirely; cards are generated, stored, AND decrypted entirely on this device, with no code path
/// that can turn stored ciphertext back into a real card number without a fresh biometric check
/// passing first, every single use).
///
/// Same hybrid-encryption shape as Android, adapted to what this platform's secure hardware
/// actually offers: the Secure Enclave only ever holds EC (P-256) keys, not RSA, so where Android
/// wraps a random per-card AES-256-GCM key with RSA-OAEP, this wraps it with ECIES
/// (SecKeyAlgorithm.eciesEncryptionCofactorVariableIVX963SHA256AESGCM) instead — the standard
/// Secure-Enclave-compatible equivalent of the same "small hybrid-wrapped key, big AES-GCM
/// payload" shape. The private key's access control (`.privateKeyUsage, .biometryCurrentSet`,
/// `.whenUnlockedThisDeviceOnly`) is what actually forces a real Face ID/Touch ID check for every
/// decrypt — there is no way to obtain a working decrypt for this key any other way, enforced by
/// the Secure Enclave itself below this file's own code. `.biometryCurrentSet` mirrors Android's
/// `setInvalidatedByBiometricEnrollment(true)`: enrolling a new face/fingerprint invalidates the
/// key (and everything encrypted to it) rather than silently trusting whoever just added
/// themselves.
///
/// addCard uses the PUBLIC key only (SecKeyCreateEncryptedData never gates behind authentication
/// for that direction — nothing sensitive in a public-key operation), same as Android; useCard is
/// the only place biometric gating actually matters.
///
/// Storage is a single local JSON file, app-private storage only (never synced, never reachable by
/// the server) — deliberately not encrypted-at-the-file-level on top of the per-field AES-GCM
/// already covering the sensitive fields themselves, same reasoning as Android's own store.
@objc(CardVaultPlugin)
public class CardVaultPlugin: CAPPlugin, CAPBridgedPlugin {
  public let identifier = "CardVaultPlugin"
  public let jsName = "CardVault"
  public let pluginMethods: [CAPPluginMethod] = [
    CAPPluginMethod(name: "listCards", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "addCard", returnType: CAPPluginReturnPromise),
    CAPPluginMethod(name: "useCard", returnType: CAPPluginReturnPromise),
  ]

  private static let keyTag = "com.akshat.bro.cardvault.ec".data(using: .utf8)!
  private static let algorithm: SecKeyAlgorithm = .eciesEncryptionCofactorVariableIVX963SHA256AESGCM

  private func genericError(_ message: String) -> NSError {
    NSError(domain: "CardVault", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
  }

  // MARK: - Local store (metadata in the clear, sensitive fields AES-GCM'd — see class header)

  private func storeURL() -> URL {
    let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("card_vault.json")
  }

  private func loadStore() -> [String: Any] {
    guard let data = try? Data(contentsOf: storeURL()),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return ["cards": [String: Any]()]
    }
    return obj
  }

  private func saveStore(_ store: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: store) else { return }
    try? data.write(to: storeURL(), options: .atomic)
  }

  // MARK: - Keypair (Secure Enclave, generated once on first use — never regenerated after, same
  // as Android: regenerating would orphan every card already wrapped to the old public key)

  private func fetchPrivateKey(context: LAContext? = nil) -> SecKey? {
    var query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: Self.keyTag,
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecReturnRef as String: true,
    ]
    if let context { query[kSecUseAuthenticationContext as String] = context }
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    guard status == errSecSuccess else { return nil }
    return (item as! SecKey)
  }

  private func ensureKeyPair() throws -> SecKey {
    if let existing = fetchPrivateKey() { return existing }
    var accessError: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
      nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], &accessError
    ) else {
      throw genericError("Could not create access control: \(accessError!.takeRetainedValue())")
    }
    let attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: Self.keyTag,
        kSecAttrAccessControl as String: access,
      ],
    ]
    var error: Unmanaged<CFError>?
    guard let privateKey = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
      throw (error!.takeRetainedValue() as Error)
    }
    return privateKey
  }

  private func encrypted(publicKey: SecKey, plaintext: Data) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let result = SecKeyCreateEncryptedData(publicKey, Self.algorithm, plaintext as CFData, &error) else {
      throw (error!.takeRetainedValue() as Error)
    }
    return result as Data
  }

  private func decrypted(privateKey: SecKey, ciphertext: Data) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let result = SecKeyCreateDecryptedData(privateKey, Self.algorithm, ciphertext as CFData, &error) else {
      throw (error!.takeRetainedValue() as Error)
    }
    return result as Data
  }

  // MARK: - JS-facing methods

  // Metadata only — brand/last4/expiry, exactly what a physical card shows on its face. No key
  // touched at all, so this needs no biometric gate; it's just reading a local file.
  @objc func listCards(_ call: CAPPluginCall) {
    let store = loadStore()
    let cards = (store["cards"] as? [String: Any]) ?? [:]
    let out: [[String: Any]] = cards.compactMap { label, value in
      guard let c = value as? [String: Any] else { return nil }
      return [
        "label": label,
        "brand": c["brand"] as? String ?? "",
        "last4": c["last4"] as? String ?? "",
        "expiryMonth": c["expiryMonth"] as? Int ?? 0,
        "expiryYear": c["expiryYear"] as? Int ?? 0,
      ]
    }
    call.resolve(["cards": out])
  }

  @objc func addCard(_ call: CAPPluginCall) {
    do {
      let privateKey = try ensureKeyPair()
      guard let publicKey = SecKeyCopyPublicKey(privateKey) else { throw genericError("no public key available") }

      let cardDict: [String: Any] = [
        "cardNumber": call.getString("cardNumber") ?? "",
        "cvv": call.getString("cvv") ?? "",
        "name": call.getString("name") ?? "",
        "zip": call.getString("zip") ?? "",
      ]
      let plaintext = try JSONSerialization.data(withJSONObject: cardDict)

      let aesKey = SymmetricKey(size: .bits256)
      let sealedCard = try AES.GCM.seal(plaintext, using: aesKey)
      guard let sealedCombined = sealedCard.combined else { throw genericError("failed to seal card data") }

      let aesKeyData = aesKey.withUnsafeBytes { Data($0) }
      let wrappedKey = try encrypted(publicKey: publicKey, plaintext: aesKeyData)

      let label = call.getString("label") ?? "card-\(Int(Date().timeIntervalSince1970 * 1000))"
      let entry: [String: Any] = [
        "brand": call.getString("brand") ?? "",
        "last4": call.getString("last4") ?? "",
        "expiryMonth": call.getInt("expiryMonth") ?? 0,
        "expiryYear": call.getInt("expiryYear") ?? 0,
        "wrappedKey": wrappedKey.base64EncodedString(),
        "sealed": sealedCombined.base64EncodedString(),
      ]

      var store = loadStore()
      var cards = (store["cards"] as? [String: Any]) ?? [:]
      cards[label] = entry
      store["cards"] = cards
      saveStore(store)

      call.resolve(["label": label])
    } catch {
      call.reject("Failed to save card: \(error.localizedDescription)")
    }
  }

  // The one operation that can turn stored ciphertext back into a real card — fires a real system
  // Face ID/Touch ID prompt, and the actual private-key decrypt only proceeds because the Secure
  // Enclave itself required it for this key, not because this code trusts a boolean. Resolves
  // { cancelled: true } on any non-success outcome (user cancel, hardware error, lockout) rather
  // than rejecting, matching Android's own useCard contract.
  @objc func useCard(_ call: CAPPluginCall) {
    guard let label = call.getString("label") else { call.reject("label is required"); return }
    let store = loadStore()
    guard let cards = store["cards"] as? [String: Any], let entry = cards[label] as? [String: Any] else {
      call.reject("No such card")
      return
    }
    let brand = entry["brand"] as? String ?? ""
    let last4 = entry["last4"] as? String ?? ""

    let context = LAContext()
    var authError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) else {
      call.reject("No biometric enrolled on this device — can't unlock a saved card without one.")
      return
    }

    context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Use \(brand) card ending \(last4)") { [weak self] success, _ in
      guard let self else { return }
      guard success else {
        call.resolve(["cancelled": true])
        return
      }
      do {
        guard let wrappedKeyB64 = entry["wrappedKey"] as? String, let wrappedKey = Data(base64Encoded: wrappedKeyB64),
              let sealedB64 = entry["sealed"] as? String, let sealedData = Data(base64Encoded: sealedB64) else {
          throw self.genericError("corrupt card entry")
        }
        // Passing the already-authenticated `context` here is what lets this decrypt proceed
        // without prompting a second time — LAContext caches its authentication for reuse by an
        // immediately-following Keychain/Secure-Enclave operation on the same context instance.
        guard let privateKey = self.fetchPrivateKey(context: context) else {
          throw self.genericError("card key not found")
        }
        let aesKeyData = try self.decrypted(privateKey: privateKey, ciphertext: wrappedKey)
        let aesKey = SymmetricKey(data: aesKeyData)
        let sealedBox = try AES.GCM.SealedBox(combined: sealedData)
        let plaintext = try AES.GCM.open(sealedBox, using: aesKey)
        guard let cardJson = try JSONSerialization.jsonObject(with: plaintext) as? [String: Any] else {
          throw self.genericError("corrupt decrypted card")
        }
        let card: [String: Any] = [
          "cardNumber": cardJson["cardNumber"] as? String ?? "",
          "cvv": cardJson["cvv"] as? String ?? "",
          "name": cardJson["name"] as? String ?? "",
          "zip": cardJson["zip"] as? String ?? "",
          "expiryMonth": entry["expiryMonth"] as? Int ?? 0,
          "expiryYear": entry["expiryYear"] as? Int ?? 0,
        ]
        call.resolve(["label": label, "brand": brand, "last4": last4, "card": card])
      } catch {
        call.reject("Decrypt failed after biometric success: \(error.localizedDescription)")
      }
    }
  }
}
