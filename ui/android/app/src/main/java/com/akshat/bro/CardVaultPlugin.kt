package com.akshat.bro

import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.File
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Replaces phone.js/wallet.js's server-side card custody entirely — see agent.js/wallet.js/
 * phone.js's own git history for the full reasoning, but the short version: the old design
 * stored the RSA-wrapped card ciphertext AND the passphrase-wrapped private key both on the
 * SERVER, and the server itself did the RSA/AES decrypt math using a passphrase the phone sent
 * it over the wire. That meant a compromised backend could capture one real passphrase during a
 * legitimate transaction and replay it offline against the stored ciphertext forever — the
 * "phone" in phone.js was really just where a secret got TYPED, not where anything was actually
 * held or decrypted. Confirmed and reasoned through directly, by request, before building this.
 *
 * This plugin makes the property real instead of simulated: cards are generated, stored, AND
 * decrypted entirely on this device. The RSA private key lives in AndroidKeyStore
 * (hardware-backed on any device with a Secure Element/TEE, and — critically —
 * setUserAuthenticationRequired(true) + a -1 validity duration means the OS itself refuses to
 * even hand a Cipher instance to this app's own process without a fresh biometric check passing
 * FIRST, every single use, no grace window, no caching. There is no code path in this file (or
 * anywhere) that can decrypt a card without that passing — not a bug to avoid, a guarantee the
 * hardware itself enforces below the app's own code.
 *
 * Same hybrid-encryption shape as the old server-side design (RSA can't directly encrypt an
 * arbitrary-length card blob, so a random per-card AES-256-GCM key does the real encrypting and
 * only that small AES key gets RSA-OAEP-wrapped) — just relocated. addCard uses the PUBLIC key
 * only, which AndroidKeyStore never gates behind authentication for an asymmetric key (there's
 * nothing sensitive in a public key operation) — adding a card is already a deliberate act via
 * the form, so no extra prompt makes sense there; useCard is the only place biometric gating
 * actually matters, since that's the one operation that can turn stored ciphertext back into a
 * real card number.
 *
 * Storage is a single local JSON file, app-private storage only (never synced, never reachable by
 * the server) — deliberately not encrypted-at-the-file-level on top of the per-field AES-GCM
 * already covering the sensitive fields themselves (cardNumber/cvv/name/zip); brand/last4/expiry
 * stay in the clear the same way a physical card already shows them on its face, matching the old
 * design's own reasoning for that split.
 */
@CapacitorPlugin(name = "CardVault")
class CardVaultPlugin : Plugin() {
  companion object {
    private const val KEYSTORE_ALIAS = "bro_card_vault_rsa"
    private const val STORE_FILE = "card_vault.json"
    private const val RSA_TRANSFORM = "RSA/ECB/OAEPWithSHA-256AndMGF1Padding"
  }

  // Generates the keypair once, on first use — never regenerated after, since regenerating would
  // orphan every card already encrypted to the old public key. setUserAuthenticationRequired +
  // validityDurationSeconds(-1) is what actually forces a real BiometricPrompt.CryptoObject flow
  // for every single private-key operation; there is no way to obtain a working Cipher for this
  // key any other way. setInvalidatedByBiometricEnrollment(true): if a new fingerprint/face gets
  // enrolled on this device, the key (and everything encrypted to it) is deliberately invalidated
  // rather than silently trusting whoever just added themselves as a valid biometric.
  // Deprecated in favor of setUserAuthenticationParameters (API 30+) — staying on the deprecated
  // call deliberately: minSdkVersion here is 24, and this is the only -1/"no grace window, fresh
  // auth every op" option that actually works that far back. Still fully functional, not removed.
  @Suppress("DEPRECATION")
  private fun ensureKeyPair(): KeyStore {
    val ks = KeyStore.getInstance("AndroidKeyStore")
    ks.load(null)
    if (!ks.containsAlias(KEYSTORE_ALIAS)) {
      val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, "AndroidKeyStore")
      val spec = KeyGenParameterSpec.Builder(KEYSTORE_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setKeySize(2048)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setUserAuthenticationRequired(true)
        .setUserAuthenticationValidityDurationSeconds(-1) // -1 = require a fresh CryptoObject-bound auth every op, no timed grace window
        .setInvalidatedByBiometricEnrollment(true)
        .build()
      gen.initialize(spec)
      gen.generateKeyPair()
    }
    return ks
  }

  private fun storeFile(): File = File(context.filesDir, STORE_FILE)

  private fun loadStore(): JSONObject {
    val f = storeFile()
    if (!f.exists()) return JSONObject().put("cards", JSONObject())
    return JSONObject(f.readText())
  }

  private fun saveStore(store: JSONObject) {
    storeFile().writeText(store.toString())
  }

  // Metadata only — brand/last4/expiry, exactly what a physical card shows on its face. No key
  // touched at all, so this needs no biometric gate; it's just reading a local file.
  @PluginMethod
  fun listCards(call: PluginCall) {
    val store = loadStore()
    val cards = store.getJSONObject("cards")
    val out = JSArray()
    cards.keys().forEach { label ->
      val c = cards.getJSONObject(label)
      val row = JSObject()
      row.put("label", label)
      row.put("brand", c.getString("brand"))
      row.put("last4", c.getString("last4"))
      row.put("expiryMonth", c.getInt("expiryMonth"))
      row.put("expiryYear", c.getInt("expiryYear"))
      out.put(row)
    }
    val result = JSObject()
    result.put("cards", out)
    call.resolve(result)
  }

  @PluginMethod
  fun addCard(call: PluginCall) {
    try {
      val ks = ensureKeyPair()
      val publicKey = ks.getCertificate(KEYSTORE_ALIAS).publicKey

      val cardJson = JSONObject()
      cardJson.put("cardNumber", call.getString("cardNumber"))
      cardJson.put("cvv", call.getString("cvv"))
      cardJson.put("name", call.getString("name"))
      cardJson.put("zip", call.getString("zip"))
      val plaintext = cardJson.toString().toByteArray(Charsets.UTF_8)

      val aesKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
      val gcmCipher = Cipher.getInstance("AES/GCM/NoPadding")
      gcmCipher.init(Cipher.ENCRYPT_MODE, aesKey)
      val iv = gcmCipher.iv
      val ciphertext = gcmCipher.doFinal(plaintext)

      val rsaCipher = Cipher.getInstance(RSA_TRANSFORM)
      rsaCipher.init(Cipher.ENCRYPT_MODE, publicKey) // public-key op — no auth gate, see class header
      val wrappedKey = rsaCipher.doFinal(aesKey.encoded)

      val label = call.getString("label") ?: "card-${System.currentTimeMillis()}"
      val entry = JSONObject()
      entry.put("brand", call.getString("brand"))
      entry.put("last4", call.getString("last4"))
      entry.put("expiryMonth", call.getInt("expiryMonth"))
      entry.put("expiryYear", call.getInt("expiryYear"))
      entry.put("wrappedKey", Base64.encodeToString(wrappedKey, Base64.NO_WRAP))
      entry.put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
      entry.put("ciphertext", Base64.encodeToString(ciphertext, Base64.NO_WRAP))

      val store = loadStore()
      store.getJSONObject("cards").put(label, entry)
      saveStore(store)

      val result = JSObject()
      result.put("label", label)
      call.resolve(result)
    } catch (e: Exception) {
      call.reject("Failed to save card: ${e.message}")
    }
  }

  // The one operation that can turn stored ciphertext back into a real card — fires a real system
  // BiometricPrompt bound (via CryptoObject) directly to the RSA private key's Cipher instance, so
  // there's no way to swap in a fake "success" without the OS itself having actually authorized
  // this exact Cipher for this exact use. Resolves { cancelled: true } on any non-success outcome
  // (user cancel, hardware error, lockout) rather than rejecting — same "not an error, just a
  // no" shape pickCard's other outcomes already use, matching handlePickCard's own contract.
  @PluginMethod
  fun useCard(call: PluginCall) {
    val label = call.getString("label")
    if (label == null) { call.reject("label is required"); return }
    val store = loadStore()
    val cardsObj = store.getJSONObject("cards")
    if (!cardsObj.has(label)) { call.reject("No such card"); return }
    val entry = cardsObj.getJSONObject(label)

    val hostActivity = activity as? FragmentActivity
    if (hostActivity == null) { call.reject("No foreground activity to show the biometric prompt"); return }

    if (BiometricManager.from(context).canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) != BiometricManager.BIOMETRIC_SUCCESS) {
      call.reject("No biometric enrolled on this device — can't unlock a saved card without one.")
      return
    }

    try {
      val ks = KeyStore.getInstance("AndroidKeyStore")
      ks.load(null)
      val privateKey = ks.getKey(KEYSTORE_ALIAS, null) as PrivateKey
      val rsaCipher = Cipher.getInstance(RSA_TRANSFORM)
      rsaCipher.init(Cipher.DECRYPT_MODE, privateKey)
      val cryptoObject = BiometricPrompt.CryptoObject(rsaCipher)

      val executor = ContextCompat.getMainExecutor(context)
      val prompt = BiometricPrompt(hostActivity, executor, object : BiometricPrompt.AuthenticationCallback() {
        override fun onAuthenticationSucceeded(authResult: BiometricPrompt.AuthenticationResult) {
          try {
            val cipher = authResult.cryptoObject!!.cipher!!
            val wrappedKey = Base64.decode(entry.getString("wrappedKey"), Base64.NO_WRAP)
            val aesKeyBytes = cipher.doFinal(wrappedKey)
            val aesKey = SecretKeySpec(aesKeyBytes, "AES")

            val gcmCipher = Cipher.getInstance("AES/GCM/NoPadding")
            val iv = Base64.decode(entry.getString("iv"), Base64.NO_WRAP)
            gcmCipher.init(Cipher.DECRYPT_MODE, aesKey, GCMParameterSpec(128, iv))
            val ciphertext = Base64.decode(entry.getString("ciphertext"), Base64.NO_WRAP)
            val plaintext = gcmCipher.doFinal(ciphertext)
            val cardJson = JSONObject(String(plaintext, Charsets.UTF_8))

            val card = JSObject()
            card.put("cardNumber", cardJson.getString("cardNumber"))
            card.put("cvv", cardJson.getString("cvv"))
            card.put("name", cardJson.getString("name"))
            card.put("zip", cardJson.getString("zip"))
            card.put("expiryMonth", entry.getInt("expiryMonth"))
            card.put("expiryYear", entry.getInt("expiryYear"))

            val out = JSObject()
            out.put("label", label)
            out.put("brand", entry.getString("brand"))
            out.put("last4", entry.getString("last4"))
            out.put("card", card)
            call.resolve(out)
          } catch (e: Exception) {
            call.reject("Decrypt failed after biometric success: ${e.message}")
          }
        }

        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
          // Covers explicit cancel, lockout, hardware unavailable — all "didn't get the card,"
          // never a hard error the caller needs to distinguish (mirrors pickCard's {cancelled}).
          val out = JSObject()
          out.put("cancelled", true)
          call.resolve(out)
        }

        override fun onAuthenticationFailed() {
          // One failed attempt (e.g. wrong finger) — the system prompt itself stays open and lets
          // the person retry; nothing to resolve/reject yet.
        }
      })

      val promptInfo = BiometricPrompt.PromptInfo.Builder()
        .setTitle("Use ${entry.getString("brand")} card ending ${entry.getString("last4")}")
        .setSubtitle("Confirm to fill this card")
        .setNegativeButtonText("Cancel")
        .build()

      // authenticate() is a UI call — must run on the main thread, same reasoning as
      // WakeWordPlugin's own Handler(Looper.getMainLooper()).post use.
      Handler(Looper.getMainLooper()).post { prompt.authenticate(promptInfo, cryptoObject) }
    } catch (e: Exception) {
      call.reject("Could not start biometric unlock: ${e.message}")
    }
  }
}
