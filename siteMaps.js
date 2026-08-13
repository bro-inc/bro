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
// cardExpirationYear, cardCvv.
//
// Verification status is tracked per entry deliberately (see each site below) — a selector
// that's never been checked against the real live page is a liability, not a convenience, if
// it's trusted the same as one that has been. Never assume "looks right" is the same as
// "verified live."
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
        // NOT verified live — reaching DoorDash's actual payment form requires a real
        // account + a live cart, which this agent shouldn't create speculatively just to
        // inspect selectors. These follow the WHATWG autocomplete standard
        // (https://html.spec.whatwg.org/multipage/form-control-infrastructure.html#autofill),
        // which is the same signal real password managers check first — a reasonable
        // default, but explicitly NOT the same confidence level as the login entry above.
        // Treat as a starting point to confirm on a real run, not a proven selector.
        verified: false,
        fields: {
          cardholderName: ['input[autocomplete="cc-name"]'],
          cardNumber: ['input[autocomplete="cc-number"]'],
          cardExpirationMonth: ['input[autocomplete="cc-exp-month"]'],
          cardExpirationYear: ['input[autocomplete="cc-exp-year"]'],
          cardCvv: ['input[autocomplete="cc-csc"]'],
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
export function findFieldSelector(url, category, field) {
  const map = getSiteMap(url);
  if (!map) return null;
  const form = map.forms.find((f) => f.category === category);
  if (!form) return null;
  const selectors = form.fields[field];
  return selectors && selectors.length > 0 ? selectors[0] : null;
}

// Whether a domain has ANY curated entry for a category at all — lets a caller decide "try the
// deterministic path first" without needing to know a specific field name up front.
export function hasSiteMap(url, category) {
  const map = getSiteMap(url);
  return !!map?.forms.some((f) => f.category === category);
}
