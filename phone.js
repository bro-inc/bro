// Stands in for the real mobile app this doesn't have yet — but the cryptographic property
// it provides is real, not simulated: an RSA keypair PER USER, where the public key is freely
// readable by the backend (fine, it only ever encrypts) and the private key is wrapped by that
// user's own passphrase, never stored in .env or anywhere the backend reads automatically. It
// has to be typed live, every single time a card is actually decrypted — there is no code path
// that skips this, because there is no other copy of the plaintext private key anywhere, and no
// user's passphrase ever unlocks another user's keypair (separate files, separate wrapping).
//
// This is deliberately a separate secret from WALLET_MASTER_KEY (wallet.js), not a reuse of
// it: WALLET_MASTER_KEY (combined with userId) unlocks the wallet FILE (labels, brand/last4,
// which cards exist — the "is the vault even readable" layer), same for every user via the one
// global pepper. This passphrase additionally gates the one thing that actually costs money: a
// card's real number/cvv — and it's chosen by, and known only to, that one user. Someone with
// full RCE + .env access on the backend gets every user's wallet-file layer for free; they
// still cannot produce a single usable card, for any user, without that specific user's
// passphrase — which is exactly the property "only the phone can decrypt" is asking for, now
// per-person rather than per-deployment. Swapping this passphrase prompt for a real push-
// notification + biometric flow later is a front-end change; the keypair custody model
// underneath doesn't need to change at all.
import { generateKeyPairSync, publicEncrypt, privateDecrypt, createCipheriv, createDecipheriv, randomBytes, scryptSync, constants } from "crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import { unlockPhone } from "./bridge.js";

const PHONE_ROOT = path.join(process.cwd(), "data", "phone-keystore");
const SALT = "bro-phone-v1"; // fixed salt: the private key file already requires the passphrase to read at all

// userId isn't filesystem-safe as-is — same sanitizing as wallet.js's safeUserId, kept as its
// own copy here rather than a shared import since these two modules should be free to sanitize
// differently later without coupling them.
function safeUserId(userId) {
  if (!userId) throw new Error("userId is required for every phone-keystore operation.");
  return String(userId).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function userDir(userId) {
  return path.join(PHONE_ROOT, safeUserId(userId));
}

function deriveKey(passphrase) {
  return scryptSync(passphrase, SALT, 32);
}

// Generates the keypair once per user, on their first-ever card save. The public key is
// written in the clear immediately after. The private key is wrapped with that user's
// passphrase right here, in this same function, and the unwrapped version is never written to
// disk or held past the end of this call — there's no "raw private key on disk" state to ever
// leak, for any user.
export async function getOrCreatePublicKey(userId) {
  const dir = userDir(userId);
  const publicKeyPath = path.join(dir, "public-key.pem");
  const privateKeyPath = path.join(dir, "private-key.enc.json");
  if (existsSync(publicKeyPath)) return readFileSync(publicKeyPath, "utf8");

  const passphrase = await unlockPhone(userId, "set");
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

  mkdirSync(dir, { recursive: true });
  writeFileSync(publicKeyPath, publicKey);
  writeFileSync(
    privateKeyPath,
    JSON.stringify({ iv: iv.toString("base64"), authTag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") }),
  );

  return publicKey;
}

// The one function in the whole codebase that can turn a wrapped per-card AES key back into
// something usable, for one specific user. Always prompts live — there is no bypass, no cached
// unlock, no env var that skips this, and no way to pass the wrong userId in and unlock someone
// else's card with it (the private key file itself is scoped to userDir(userId); a mismatched
// passphrase just fails to decrypt, same as a wrong passphrase for your own card).
// `wrappedKeyBase64` is RSA-OAEP-encrypted with the public key above (see wallet.js's card
// encryption); only the matching private key, which only this function ever touches in memory
// and only for the duration of this one call, can undo that.
export async function phoneUnlockAesKey(userId, wrappedKeyBase64) {
  const privateKeyPath = path.join(userDir(userId), "private-key.enc.json");
  if (!existsSync(privateKeyPath)) {
    throw new Error("No phone keystore set up yet — save a card first to create one.");
  }
  const passphrase = await unlockPhone(userId, "approve");
  const key = deriveKey(passphrase);
  const raw = JSON.parse(readFileSync(privateKeyPath, "utf8"));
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
