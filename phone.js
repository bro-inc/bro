// Stands in for the real mobile app this doesn't have yet — but the cryptographic property
// it provides is real, not simulated: an RSA keypair where the public key is freely readable
// by the backend (fine, it only ever encrypts) and the private key is wrapped by its own
// passphrase that is NEVER stored in .env or anywhere the backend reads automatically. It has
// to be typed live, every single time a card is actually decrypted — there is no code path
// that skips this, because there is no other copy of the plaintext private key anywhere.
//
// This is deliberately a separate secret from WALLET_MASTER_KEY (wallet.js), not a reuse of
// it: WALLET_MASTER_KEY unlocks the wallet FILE (labels, brand/last4, which cards exist —
// the "is the vault even readable" layer). This passphrase additionally gates the one thing
// that actually costs money: a card's real number/cvv. Someone with full RCE + .env access on
// the backend gets the first layer for free; they still cannot produce a usable card without
// this second, structurally separate secret — which is exactly the property "only the phone
// can decrypt" is asking for. Swapping this passphrase prompt for a real push-notification +
// biometric flow later is a front-end change; the keypair custody model underneath doesn't
// need to change at all.
import { generateKeyPairSync, publicEncrypt, privateDecrypt, createCipheriv, createDecipheriv, randomBytes, scryptSync, constants } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import { askSecret } from "./prompts.js";

const PHONE_DIR = path.join(process.cwd(), "data", "phone-keystore");
const PUBLIC_KEY_PATH = path.join(PHONE_DIR, "public-key.pem");
const PRIVATE_KEY_PATH = path.join(PHONE_DIR, "private-key.enc.json");
const SALT = "bro-phone-v1"; // fixed salt: the private key file already requires the passphrase to read at all

function deriveKey(passphrase) {
  return scryptSync(passphrase, SALT, 32);
}

// Generates the keypair once, on first-ever card save. The public key is written in the
// clear immediately after. The private key is wrapped with the passphrase right here, in
// this same function, and the unwrapped version is never written to disk or held past the
// end of this call — there's no "raw private key on disk" state to ever leak.
export async function getOrCreatePublicKey() {
  if (existsSync(PUBLIC_KEY_PATH)) return readFileSync(PUBLIC_KEY_PATH, "utf8");

  console.log(
    "\nSetting up the phone keystore for the first time. This passphrase will be required " +
      "every time a saved card is actually used — it's a separate secret from the wallet " +
      "master key, and is never stored anywhere the backend can read on its own.",
  );
  const passphrase = await askSecret("Set a phone passphrase: ");
  if (!passphrase) throw new Error("A phone passphrase is required to set up card storage.");

  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  const key = deriveKey(passphrase);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(privateKey, "utf8"), cipher.final()]);

  mkdirSync(PHONE_DIR, { recursive: true });
  writeFileSync(PUBLIC_KEY_PATH, publicKey);
  writeFileSync(
    PRIVATE_KEY_PATH,
    JSON.stringify({ iv: iv.toString("base64"), authTag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }),
  );

  return publicKey;
}

// The one function in the whole codebase that can turn a wrapped per-card AES key back into
// something usable. Always prompts live — there is no bypass, no cached unlock, no env var
// that skips this. `wrappedKeyBase64` is RSA-OAEP-encrypted with the public key above (see
// wallet.js's card encryption); only the matching private key, which only this function ever
// touches in memory and only for the duration of this one call, can undo that.
export async function phoneUnlockAesKey(wrappedKeyBase64) {
  if (!existsSync(PRIVATE_KEY_PATH)) {
    throw new Error("No phone keystore set up yet — save a card first to create one.");
  }
  const passphrase = await askSecret("Approve card use — enter phone passphrase: ");
  const key = deriveKey(passphrase);
  const raw = JSON.parse(readFileSync(PRIVATE_KEY_PATH, "utf8"));
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "base64"));
  decipher.setAuthTag(Buffer.from(raw.authTag, "base64"));

  let privateKey;
  try {
    privateKey = Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("Wrong phone passphrase — card use denied.");
  }

  return privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(wrappedKeyBase64, "base64"));
}
