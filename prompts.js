// Terminal I/O for everything that has to be resolved by an actual human at the keyboard
// instead of the model: missing credentials, card entry/selection, ask_user, and
// request_confirmation. Nothing that passes through here is ever put in a model message.

import readline from "node:readline";
import { readFileSync } from "node:fs";
import { luhnCheck, detectBrand, validateExpiry, validateCvv, validateZip } from "./wallet.js";

let rl = null;
function getRl() {
  if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}

export function closePrompts() {
  rl?.close();
  rl = null;
}

// Piped/non-TTY stdin (scripted invocation, or an automated caller) hits a real Node
// readline quirk otherwise: a non-TTY stream reaching EOF between two rl.question() calls
// can make the interface close itself, so a later call either hangs forever or throws
// "readline was closed" (seen directly running this against piped input) instead of just
// working the way a real terminal session always does. Fix: read all of stdin up front and
// serve it line by line, never touching rl.question() for a non-TTY stream at all.
let pipedLines = null;
let pipedIndex = 0;
function nextPipedLine() {
  if (pipedLines === null) {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      // no piped input at all (e.g. stdin closed/redirected from /dev/null) — treat as EOF
    }
    pipedLines = raw.split("\n");
  }
  return (pipedLines[pipedIndex++] ?? "").trim();
}

export function askPlain(question) {
  if (!process.stdin.isTTY) {
    process.stdout.write(question);
    const line = nextPipedLine();
    process.stdout.write(line + "\n");
    return Promise.resolve(line);
  }
  return new Promise((resolve) => getRl().question(question, (answer) => resolve(answer.trim())));
}

// Plain visible input by default — same validation/retry behavior as always, just no
// asterisk masking, and it sidesteps the raw-mode keystroke reader below entirely (that path
// has had real rough edges — a paste being silently swallowed, chiefly). Set
// WALLET_MASK_SECRETS=1 to opt back into masked input (readline has no built-in hidden-input
// mode, so that path reads raw keystrokes itself and echoes '*' instead of the real
// character) if that's ever worth it again for a real card/password over someone's shoulder.
export function askSecret(question) {
  const stdin = process.stdin;
  if (!stdin.isTTY || process.env.WALLET_MASK_SECRETS !== "1") return askPlain(question);

  return new Promise((resolve) => {
    process.stdout.write(question);
    let value = "";
    let done = false;
    getRl().pause();
    stdin.setRawMode(true);
    const finish = () => {
      if (done) return;
      done = true;
      stdin.setRawMode(false);
      stdin.removeListener("data", onData);
      getRl().resume();
      process.stdout.write("\n");
      resolve(value);
    };
    // A 'data' event is not guaranteed to be exactly one keystroke — pasting a card number
    // (very likely how this actually gets used) delivers the whole string, often with a
    // trailing newline, as ONE multi-character chunk. Treating that whole chunk as a single
    // character (the original bug here) meant a pasted value never matched any of the
    // single-character comparisons below, silently absorbing it into `value` with nothing
    // ever resolving — looked exactly like the prompt hanging after pressing enter. Iterate
    // the chunk character by character instead.
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        if (done) return;
        if (char === "\n" || char === "\r" || char === "") {
          finish();
          return; // ignore anything after enter in the same chunk
        }
        if (char === "") process.exit(130); // Ctrl+C
        if (char === "" || char === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        value += char;
        process.stdout.write("*");
      }
    };
    stdin.on("data", onData);
  });
}

// Numbered picker. `items` are pre-formatted display strings (never raw secrets — e.g. a
// card label + last4, not the full number). Always includes "add new" and "cancel" so a
// wrong-guess tool call never forces a real choice out of the human.
export async function askChoice(header, items, { addLabel, cancelLabel = "Cancel" } = {}) {
  console.log(`\n${header}`);
  items.forEach((item, i) => console.log(`  ${i + 1}) ${item}`));
  const addIndex = addLabel ? items.length + 1 : null;
  if (addLabel) console.log(`  ${addIndex}) ${addLabel}`);
  const cancelIndex = items.length + (addLabel ? 2 : 1);
  console.log(`  ${cancelIndex}) ${cancelLabel}`);

  while (true) {
    const answer = await askPlain("> ");
    const n = Number(answer);
    if (n === cancelIndex) return { cancelled: true };
    if (addIndex && n === addIndex) return { addNew: true };
    if (n >= 1 && n <= items.length) return { index: n - 1 };
    // A real terminal will eventually give a valid answer, so looping is fine there. Piped/
    // non-TTY input that's already run dry (askPlain returning "" forever past EOF) never
    // will — retrying against it is an infinite loop, not a retry, so treat an empty answer
    // on non-TTY input as a cancel instead of spinning forever.
    if (!process.stdin.isTTY && answer === "") return { cancelled: true };
    console.log(`Enter a number 1-${cancelIndex}.`);
  }
}

// Collects and validates a new card interactively — same class of checks a password manager
// runs at save time (Luhn checksum, expiry not already past, CVV length matched to brand,
// zip format). Typo-catching only, not proof the card is real/active/funded; re-prompts in
// place on failure, same UX as 1Password's inline retry.
export async function collectNewCard() {
  console.log("\nAdding a new card.");
  const name = await askPlain("Name on card: ");

  let cardNumber, brand;
  while (true) {
    cardNumber = (await askSecret("Card number: ")).replace(/\D/g, "");
    if (!luhnCheck(cardNumber)) {
      console.log("That doesn't look like a valid card number (failed checksum) — check for a typo.");
      continue;
    }
    brand = detectBrand(cardNumber);
    break;
  }

  let expiryMonth, expiryYear;
  while (true) {
    const raw = await askPlain("Expiry (MM/YY): ");
    const m = raw.match(/^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/);
    if (!m) {
      console.log("Enter it as MM/YY, e.g. 04/28.");
      continue;
    }
    const check = validateExpiry(m[1], m[2]);
    if (!check.ok) {
      console.log(check.error);
      continue;
    }
    expiryMonth = String(Number(m[1])).padStart(2, "0");
    expiryYear = m[2].length === 2 ? String(2000 + Number(m[2])) : m[2];
    break;
  }

  let cvv;
  while (true) {
    cvv = await askSecret(`CVV (${brand === "amex" ? "4 digits" : "3 digits"}): `);
    const check = validateCvv(cvv, brand);
    if (!check.ok) {
      console.log(check.error);
      continue;
    }
    break;
  }

  let zip;
  while (true) {
    zip = await askPlain("Billing zip: ");
    const check = validateZip(zip);
    if (!check.ok) {
      console.log(check.error);
      continue;
    }
    break;
  }

  const label = await askPlain('Save this card as (e.g. "personal-visa"): ');
  return { label: label || `${brand}-${cardNumber.slice(-4)}`, card: { cardNumber, expiryMonth, expiryYear, cvv, name, zip } };
}

// Links a Privacy.com account instead of manually entering a real card — see wallet.js's
// header comment on the privacy-backed path for why this is the stronger option: no real card
// number ever gets stored here, only the API key (itself phone-gated, same as a manual card's
// secret fields), and a fresh single-use virtual card gets minted per checkout instead. The
// user gets their own API key from their own Privacy.com account (Plus plan, $5/mo — this app
// never sees their actual bank/card, that link lives entirely on Privacy.com's side).
export async function collectVirtualCardSource() {
  console.log("\nLinking a Privacy.com account (issues a fresh single-use virtual card per checkout).");
  console.log("Get your API key from https://www.privacy.com (Plus plan or higher required for API access).");
  const apiKey = await askSecret("Privacy.com API key: ");
  const name = await askPlain("Name on card (as Privacy.com has it on file): ");

  let zip;
  while (true) {
    zip = await askPlain("Billing zip: ");
    const check = validateZip(zip);
    if (!check.ok) {
      console.log(check.error);
      continue;
    }
    break;
  }

  let defaultSpendLimitCents;
  while (true) {
    const raw = await askPlain("Default spend limit per checkout, in dollars (used when a page's price isn't readable — e.g. 50): ");
    const dollars = Number(raw);
    if (!Number.isFinite(dollars) || dollars <= 0) {
      console.log("Enter a positive dollar amount, e.g. 50.");
      continue;
    }
    defaultSpendLimitCents = Math.round(dollars * 100);
    break;
  }

  const label = await askPlain('Save this as (e.g. "privacy-default"): ');
  return {
    label: label || "privacy-virtual",
    source: { apiKey, name, zip, defaultSpendLimitCents },
  };
}

export async function askYesNo(question) {
  while (true) {
    const answer = (await askPlain(`${question} (y/n) `)).toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    // Same fix as askChoice: piped/non-TTY input that's run dry never produces a valid
    // answer, so retrying is an infinite loop, not a retry. Fails closed (declined) rather
    // than hanging — this backs a real commit-something gate (request_confirmation), so an
    // ambiguous/exhausted answer should never be treated as approval.
    if (!process.stdin.isTTY && answer === "") return false;
    console.log("Please answer y or n.");
  }
}
