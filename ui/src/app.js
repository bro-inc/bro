import { GoogleSignIn } from "@capawesome/capacitor-google-sign-in";

// TODO(you): the Web client ID from Google Cloud Console — required on ALL platforms per the
// plugin's own docs, even for the native iOS/Android flows (it's used as the "server client
// ID" so the resulting idToken is verifiable). Nothing here works until this is real.
const GOOGLE_WEB_CLIENT_ID = "REPLACE_ME.apps.googleusercontent.com";

const button = document.getElementById("google-btn");
const finePrint = document.querySelector(".fine-print");

async function init() {
  try {
    await GoogleSignIn.initialize({ clientId: GOOGLE_WEB_CLIENT_ID });
  } catch (e) {
    // Fails loudly and visibly rather than silently — a misconfigured client ID should never
    // look like "the button just doesn't work."
    setError(`Google Sign-In failed to initialize: ${e.message ?? e}`);
  }
}

function setError(message) {
  finePrint.textContent = message;
  finePrint.classList.add("error");
}

function setBusy(busy) {
  button.disabled = busy;
  button.querySelector("span").textContent = busy ? "Signing in…" : "Continue with Google";
}

async function handleSignIn() {
  setBusy(true);
  try {
    const result = await GoogleSignIn.signIn();
    // result: { idToken, userId, email, displayName, givenName, familyName, imageUrl,
    // accessToken, serverAuthCode }. Real Google OAuth never hands you the account's actual
    // password — this is an ID token/session, not a credential you can later replay by typing
    // it into a form. That's a real mismatch with today's wallet.js PROVIDERS.google_oauth
    // shape (identityFields: ["email"], secretFields: ["password"]) — this app login should
    // save just the email as the identity, with no password, and let the backend's own
    // browser-agent flow (load_login) ask for a password only if it ever actually lands on a
    // real password field for that account, same as it does today for any first-time login.
    //
    // TODO: no backend endpoint exists yet to receive this and write it into wallet.js's
    // `identities` store. This just logs it for now — wiring that up is the next real step,
    // not done here.
    console.log("Signed in:", { email: result.email, displayName: result.displayName });
    await saveToWallet(result);
  } catch (e) {
    setBusy(false);
    if (e.message?.includes("SIGN_IN_CANCELED")) return; // user backed out, not an error
    setError(`Sign-in failed: ${e.message ?? e}`);
  }
}

async function saveToWallet(result) {
  // TODO: replace with a real call to the backend once that API exists. Intentionally not
  // guessing its shape here rather than inventing an endpoint that doesn't exist.
  console.log("Would save to wallet as a google_oauth identity:", result.email);
}

button.addEventListener("click", handleSignIn);
init();
