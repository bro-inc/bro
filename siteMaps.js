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
// { frame, selector } (selector scoped inside an iframe). `frame` is a CSS selector for the
// <iframe> element itself, matched via Playwright's frameLocator, NOT a positional index — or
// an ARRAY of selectors for a field nested inside more than one iframe (each resolved inside
// the previous one; confirmed necessary for Uber Eats, whose card fields are a third-party
// Braintree iframe nested inside Uber's own wrapper iframe). See tools.js resolveRoot.
// findFieldSelector always normalizes to { selector, frame } so callers don't need to check
// which shape a given site used.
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
        // FULLY verified live (2026) via real Playwright/CDP access to a signed-in
        // account's "Add credit or debit card" form (page-JS inspection alone, used for
        // the first pass, could only confirm the outer frame — see git history on this
        // entry for that partial state and why it was left blank on purpose rather than
        // guessed).
        //
        // Real architecture, confirmed field-by-field: the outer wrapper is Uber's own
        // first-party iframe (title "Uber - Payment Selection", stable across the "pick a
        // saved card" list and "add new card" subviews). Nested INSIDE that, the actual
        // card fields are Braintree Hosted Fields (src on
        // d2rncz2hcm43rl.cloudfront.net/.../hosted-fields-frame.min.html) — a well-known
        // third-party PCI vendor, same category of thing as DoorDash's VGS Collect, but
        // nested one level deeper (page -> Uber's iframe -> Braintree's iframe -> input)
        // instead of DoorDash's flat (page -> VGS iframe -> input). This is exactly why
        // tools.js's resolveRoot grew array-of-selectors (frame chain) support — a single
        // frameLocator can't reach a doubly-nested field.
        //
        // Each Braintree field iframe has its own stable, descriptive title
        // ("Secure Credit Card Frame - Credit Card Number", "- Expiration Date", "- CVV",
        // "- Postal Code" — a "- KCP Pin" one also exists for Korean cards, irrelevant
        // here). Confirmed real inner <input> ids by reading each frame's actual DOM via
        // Playwright (crosses the origin boundary fine, unlike page-JS): each frame has
        // one PLAIN-id primary field (credit-card-number / expiration / cvv / postal-code)
        // plus a full set of "-autofill-field"-suffixed decoy inputs alongside it — an
        // anti-leakage technique so a browser's own autofill can't cross-fill the wrong
        // value into the wrong frame. The plain-id one is the real target; the
        // "-autofill-field" ones are deliberately NOT used here.
        //
        // Expiration is confirmed ONE combined "MM / YY" box (id="expiration",
        // autocomplete="cc-exp") — same shape as DoorDash, not separate month/year.
        // No cardholderName field renders in this form. Country (dropdown) and Nickname
        // (optional text) exist in the OUTER Uber iframe but aren't in our field
        // vocabulary, so intentionally omitted.
        verified: { selectors: "live, 2026 (frame chain + field confirmed via Playwright/CDP)", fields: ["cardNumber", "cardExpirationDate", "cardCvv", "zipCode"] },
        fields: {
          cardNumber: [
            {
              frame: ['iframe[title="Uber - Payment Selection"]', 'iframe[title="Secure Credit Card Frame - Credit Card Number"]'],
              selector: "#credit-card-number",
            },
          ],
          cardExpirationDate: [
            {
              frame: ['iframe[title="Uber - Payment Selection"]', 'iframe[title="Secure Credit Card Frame - Expiration Date"]'],
              selector: "#expiration",
            },
          ],
          cardCvv: [
            {
              frame: ['iframe[title="Uber - Payment Selection"]', 'iframe[title="Secure Credit Card Frame - CVV"]'],
              selector: "#cvv",
            },
          ],
          zipCode: [
            {
              frame: ['iframe[title="Uber - Payment Selection"]', 'iframe[title="Secure Credit Card Frame - Postal Code"]'],
              selector: "#postal-code",
            },
          ],
        },
      },
    ],
  },
  // Uber rides — NOT the same host as the ubereats.com entry above, even though it's the
  // same company/account. Deliberately keyed separately rather than merged under "uber.com"
  // because siteKeyFromUrl only strips "www."/"m." prefixes, not arbitrary subdomains — a
  // page on riders.uber.com or www.uber.com would NOT match a "uber.com"-keyed entry, and
  // this was only verified on wallet.uber.com specifically (reached via account menu ->
  // Wallet -> Add Payment Method, not via an in-progress ride-request checkout screen).
  //
  // Verified live (2026), via real Playwright/CDP access (same technique as the Uber Eats
  // entry above — page-JS inspection alone can't cross into these frames). Confirmed: this
  // reuses the EXACT SAME Braintree Hosted Fields payments infrastructure as Uber Eats —
  // byte-identical field ids, names, and iframe titles, just a different outer wrapper
  // title ("Uber - Add a payment method" here vs. "Uber - Payment Selection" for Eats) and
  // different top-level host. Real shortcut, not assumed: this is genuinely the same vendor
  // integration shared across Uber's products, confirmed rather than guessed from the
  // company relationship alone.
  //
  // OPEN QUESTION, not yet answered: whether requesting/paying for an actual ride embeds
  // this same payments_hub iframe inline on riders.uber.com/www.uber.com during checkout,
  // or redirects through wallet.uber.com the way the account-menu path does. If it's
  // inline on a different host, THIS entry won't be found by findFieldSelector for that
  // flow and a second entry keyed under that host would be needed — don't assume this one
  // entry covers every place Uber accepts a card without checking.
  "wallet.uber.com": {
    forms: [
      {
        category: "payment",
        verified: { selectors: "live, 2026 (frame chain + field confirmed via Playwright/CDP)", fields: ["cardNumber", "cardExpirationDate", "cardCvv", "zipCode"] },
        fields: {
          cardNumber: [
            {
              frame: ['iframe[title="Uber - Add a payment method"]', 'iframe[title="Secure Credit Card Frame - Credit Card Number"]'],
              selector: "#credit-card-number",
            },
          ],
          cardExpirationDate: [
            {
              frame: ['iframe[title="Uber - Add a payment method"]', 'iframe[title="Secure Credit Card Frame - Expiration Date"]'],
              selector: "#expiration",
            },
          ],
          cardCvv: [
            {
              frame: ['iframe[title="Uber - Add a payment method"]', 'iframe[title="Secure Credit Card Frame - CVV"]'],
              selector: "#cvv",
            },
          ],
          zipCode: [
            {
              frame: ['iframe[title="Uber - Add a payment method"]', 'iframe[title="Secure Credit Card Frame - Postal Code"]'],
              selector: "#postal-code",
            },
          ],
        },
      },
    ],
  },
  "grubhub.com": {
    forms: [
      {
        category: "payment",
        // Verified live (2026) via real Playwright/CDP access (account menu -> Payments ->
        // Add a new credit/debit card, at grubhub.com/account/payment).
        //
        // A THIRD distinct card-field architecture, different from both other sites mapped
        // so far — worth noting since it's the simplest one seen yet. Grubhub uses PayPal's
        // "Zoid" cross-domain component framework (checkout.com/paypal's own open-source
        // cross-domain UI library), hosted at cc.grubhub.com, component named
        // "credit_card_entry_zoid_component". Unlike DoorDash (4 separate vendor iframes)
        // or Uber (4 separate vendor iframes nested inside 1 wrapper), Grubhub puts ALL
        // FOUR fields together in ONE single iframe — confirmed via Playwright crossing the
        // origin boundary (page-JS inspection alone can't, same as every other site here).
        //
        // Frame selector uses the iframe's `title` attribute — confirmed stable and
        // human-readable ("credit_card_entry_zoid_component"). Its `name` attribute is NOT
        // usable: it's a long, per-session-encoded string containing the CDP-visible page
        // state (confirmed different across two page loads), the zoid framework's own
        // cross-domain wiring, not a stable identifier — don't be tempted to use it.
        //
        // Expiration confirmed as one combined "MM/YY" box (id="expirationDate",
        // autocomplete="cc-exp") — same shape as every other site mapped so far. No
        // cardholderName field in this form.
        verified: { selectors: "live, 2026 (frame + field confirmed via Playwright/CDP)", fields: ["cardNumber", "cardExpirationDate", "cardCvv", "zipCode"] },
        fields: {
          cardNumber: [{ frame: ['iframe[title="credit_card_entry_zoid_component"]'], selector: "#cardNumber" }],
          cardExpirationDate: [{ frame: ['iframe[title="credit_card_entry_zoid_component"]'], selector: "#expirationDate" }],
          cardCvv: [{ frame: ['iframe[title="credit_card_entry_zoid_component"]'], selector: "#securityCode" }],
          zipCode: [{ frame: ['iframe[title="credit_card_entry_zoid_component"]'], selector: "#postalCode" }],
        },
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
