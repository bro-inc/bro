// Deterministic, curated field selectors for specific sites — the point is that the model
// never decides which field is which on a mapped site; it looks the selector up here and
// types into exactly that, the same way Bitwarden's "Fill Assist" (backed by their open-source
// Map the Web project, https://github.com/bitwarden/map-the-web, GPL-3.0) does for autofill.
// This file follows that project's schema/field-name vocabulary on purpose — no reason to
// invent a different shape for the same problem — but the actual entries here are our own,
// hand-curated for the sites this agent actually needs; Map the Web's real dataset doesn't
// cover food-delivery/rideshare sites as of this writing (checked directly: ~21 domains total,
// none of them DoorDash/Uber/etc., and no entry anywhere has card fields populated yet, even
// though the schema supports them).
//
// Why this exists at all, not just "the model reads the page and figures it out": a page's own
// content (a review, a listing description, a compromised ad) is exactly what an agent reads to
// decide where to click/type — see project discussion. A selector looked up here never comes
// from anything the page said; it's fixed, reviewed, checked in. Injected content on a mapped
// site's page has nothing to influence, because nothing about field targeting depends on page
// content at all for these fields.
//
// Field key vocabulary (subset actually used below, matches Map the Web's forms.v1 schema):
// username, password, email, cardholderName, cardNumber, cardExpirationMonth,
// cardExpirationYear, cardExpirationDate (combined MM/YY — some processors render one box,
// not two; use this instead of the Month/Year pair when that's what the live page has),
// cardCvv, zipCode.
//
// Verification status is tracked per entry deliberately (see each site below) — a selector
// that's never been checked against the real live page is a liability, not a convenience, if
// it's trusted the same as one that has been. Never assume "looks right" is the same as
// "verified live."
//
// A field entry is either a plain CSS selector string (targets the top-level page) or
// { frame, selector } (selector scoped inside an iframe — `frame` is a CSS selector for the
// <iframe> element itself, matched via Playwright's frameLocator, NOT a positional index; see
// tools.js resolveRoot). findFieldSelector always normalizes to { selector, frame } so callers
// don't need to check which shape a given site used.
export const SITE_MAPS = {
  "doordash.com": {
    forms: [
      {
        category: "account-login",
        // Verified directly against the real live page (identity.doordash.com, the
        // login redirect target for doordash.com) — NOT guessed. The email field's own
        // `id` is React's auto-generated useId() output (e.g. "fieldWrapper-:r3:") and
        // changes on every render — confirmed directly, so deliberately NOT used here;
        // `autocomplete="username"` is present and stable, used instead.
        verified: { selectors: "live, 2026", fields: ["username"] },
        fields: {
          username: ['input[type="email"][autocomplete="username"]'],
        },
      },
      {
        category: "payment",
        // Verified live (2026) against a real, human-signed-in DoorDash account's
        // "Add New Card" form on /consumer/checkout/. Materially different from the
        // WHATWG-autocomplete guess this replaced: DoorDash's card fields are NOT
        // same-origin <input> elements at all — they're hosted by VGS Collect
        // (js.verygoodvault.com/vgs-collect/...), one cross-origin iframe PER field,
        // dropped in among 15+ other iframes (Stripe controllers for other payment
        // methods, PayPal, Venmo, reCAPTCHA, hCaptcha, ad pixels). Confirmed via
        // document.querySelectorAll('iframe') from the top-level page — there is no
        // input to select on doordash.com's own document; the iframe itself has to be
        // the target (see tools.js resolveRoot's string-selector frame support).
        // Each VGS iframe's `title` attribute is stable and field-specific (not an
        // auto-generated id) — confirmed by reading the live src/title of all 4 field
        // iframes side by side. Selector inside each iframe is `input` — VGS Collect
        // renders exactly one field per iframe, so no further disambiguation is
        // needed; the exact inner id/name/class was NOT directly readable (cross-origin
        // page JS can't reach into a different-origin iframe's document the way this
        // inspection ran), but Playwright's frameLocator crosses origins fine via CDP,
        // so `input` inside the frame-scoped root is expected to resolve uniquely.
        //
        // IMPORTANT: expiration is ONE combined "MM / YY" box (confirmed from the live
        // iframe's own src: type=card-expiration-date, placeholder="MM / YY", with a
        // `serializers` param that splits it server-side into exp_month/exp_year) — NOT
        // two separate inputs. Using cardExpirationMonth/cardExpirationYear here the way
        // the placeholder guess originally did would type into the same box twice and
        // corrupt it. cardExpirationDate (combined) is correct for this site.
        //
        // No cardholderName field exists in this form at all (DoorDash doesn't collect
        // one separately) and there's no cardType field (brand is auto-detected from
        // the number) — both omitted rather than guessed. zipCode's iframe title
        // ("Secure text input frame") is generic/reused for any VGS type=text field, so
        // its selector matches on the iframe's src containing the field's own `name`
        // param instead, which is specific to this field.
        verified: { selectors: "live, 2026 (frame title/src + field type only)", fields: ["cardNumber", "cardExpirationDate", "cardCvv", "zipCode"] },
        fields: {
          cardNumber: [{ frame: 'iframe[title="Secure card number input frame"]', selector: "input" }],
          cardExpirationDate: [{ frame: 'iframe[title="Secure card expiration date input frame"]', selector: "input" }],
          cardCvv: [{ frame: 'iframe[title="Secure card security code input frame"]', selector: "input" }],
          zipCode: [{ frame: 'iframe[src*="name=zip-code"]', selector: "input" }],
        },
      },
    ],
  },
  "ubereats.com": {
    forms: [
      {
        category: "payment",
        // PARTIALLY verified live (2026), against a real signed-in account's "Add credit or
        // debit card" form at ubereats.com/checkout. Confirmed real, on-screen fields: Card
        // Number, Exp. Date (one combined MM/YY box, same as DoorDash — not separate
        // month/year), Security Code, Country (dropdown, not in our vocab), Zip Code,
        // Nickname (optional, not in our vocab). No cardholderName field.
        //
        // Architecture is genuinely different from DoorDash's, not just a different
        // selector: the ENTIRE payment form — "pick a saved card" list AND "add new card"
        // subview both — lives inside ONE first-party iframe (payments.ubereats.com),
        // titled "Uber - Payment Selection". Confirmed that title stays constant across
        // both subviews (checked directly), so `iframe[title="Uber - Payment Selection"]`
        // is a real, live-confirmed frame selector — NOT a guess.
        //
        // What's NOT verified: the individual field selectors inside that iframe. Unlike
        // DoorDash's VGS iframes (one field per iframe, so plain `input` needs zero
        // disambiguation), this one iframe hosts every field together, so a real selector
        // per field is required and none could be confirmed — payments.ubereats.com is a
        // separate origin, and page-JS inspection is blocked from reading into it the same
        // way it was for DoorDash's VGS frames (confirmed: reading .contentDocument throws
        // SecurityError). Deliberately left the `fields` map below empty rather than guess
        // field selectors with zero DOM evidence — a wrong guess here is worse than no
        // entry, since multiple fields share this iframe and picking the wrong one could
        // type a CVV into a card-number box instead of just failing cleanly. Someone with
        // real Playwright/CDP access to this frame (which crosses this origin boundary
        // fine, unlike this page-JS inspection) needs to fill these in for real before
        // fill_mapped_field can work for Uber Eats payment.
        verified: { selectors: "live, 2026 (frame only — inner fields NOT verified)", fields: [] },
        fields: {},
      },
    ],
  },
};

// Normalizes e.g. "https://m.doordash.com/store/x" -> "doordash.com", same convention as
// wallet.js's siteKeyFromUrl — kept as a separate copy rather than importing from wallet.js so
// this file has zero dependency on the wallet at all (it's static, unauthenticated, curated
// data — nothing here should ever need a wallet password or master key to read).
function siteKeyFromUrl(url) {
  try {
    return new URL(url).hostname.replace(/^www\.|^m\./, "");
  } catch {
    return String(url).toLowerCase();
  }
}

export function getSiteMap(url) {
  return SITE_MAPS[siteKeyFromUrl(url)] || null;
}

// The one lookup callers actually need: "does this domain have a curated map for this category
// of form, and if so, what selector(s) exist for this specific field?" Returns null if there's
// no map, no matching category, or no entry for that field — callers should fall back to the
// normal snapshot/grep/type_saved path in every one of those cases, not treat null as an error.
// Always returns { selector, frame } — frame is undefined for a top-level (non-iframe) field,
// so callers can pass it straight through to typeSecretBySelector's `frame` option unchanged.
export function findFieldSelector(url, category, field) {
  const map = getSiteMap(url);
  if (!map) return null;
  const form = map.forms.find((f) => f.category === category);
  if (!form) return null;
  const entries = form.fields[field];
  if (!entries || entries.length === 0) return null;
  const entry = entries[0];
  return typeof entry === "string" ? { selector: entry, frame: undefined } : entry;
}

// Whether a domain has ANY curated entry for a category at all — lets a caller decide "try the
// deterministic path first" without needing to know a specific field name up front.
export function hasSiteMap(url, category) {
  const map = getSiteMap(url);
  return !!map?.forms.some((f) => f.category === category);
}
