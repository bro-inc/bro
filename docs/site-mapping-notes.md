# Notes on mapping new sites into siteMaps.js

Findings from live-verifying DoorDash, Uber Eats, and Instacart (2026) — recorded so this
doesn't get re-investigated from scratch for every new site. Short version: **there is no
shortcut on the login wall, but there's a real, common pattern on the card-field
architecture once you're past it.** Read this before spending time re-discovering either
half of that.

## What we were hoping to find

A shared pattern across sites — a common card-form vendor, a common guest-checkout depth,
anything that would let one investigation cover multiple sites — so that expanding
`siteMaps.js` wouldn't require a full live-verification pass (a human logging into a real
account, Claude inspecting the resulting DOM) for every single site.

## What we actually found

Two separate questions, two separate answers.

**1. Where's the guest wall?** No shortcut here — genuinely different per site:

| Site | Where the guest wall is |
|---|---|
| DoorDash | Before checkout starts — step 1 of `/consumer/checkout/` is a forced sign-in/sign-up screen |
| Uber Eats | Mid-checkout — delivery details, delivery options, and even opening "Add payment method" all work as a guest, but actually loading the real payment iframe requires auth |
| Instacart | Mid-*browse* — a forced email/sign-up modal appears before you can even open a store's cart, with no visible dismiss/X |

Every site needs a real, human-logged-in session to reach real card fields; where the wall
sits just varies (browse-time vs. checkout-time vs. payment-step-time). Budget "someone
signs in" as a fixed cost per site, not a one-time cost that amortizes.

**2. What does the card form look like once you're past the wall?** More common than first
thought at the vendor level, but NOT standardized in shape — four sites mapped so far, three
different shapes, all from known third-party PCI vendors rather than same-origin `<input>`s.

| Site | Card-field architecture |
|---|---|
| DoorDash | Flat: page → 4 separate VGS Collect (`js.verygoodvault.com`) iframes, one per field |
| Uber Eats | Nested: page → Uber's own first-party wrapper iframe (title "Uber - Payment Selection") → 4 separate Braintree Hosted Fields iframes inside *that*, one per field |
| Uber rides | Identical to Uber Eats — literally the same Braintree integration, reused across products, just a different host (`wallet.uber.com`) and outer wrapper title ("Uber - Add a payment method"). The one confirmed real shortcut so far: verify a sister product actually reuses infra before assuming it, but when a company owns multiple sites, checking is cheap and can pay off |
| Grubhub | Flat, but ALL FOUR fields together in ONE iframe: PayPal's "Zoid" cross-domain component framework, hosted at `cc.grubhub.com`, titled "credit_card_entry_zoid_component" |

Takeaway, corrected from the earlier draft of this doc: it is NOT safe to assume "one iframe
per field" as a universal shape — Grubhub alone disproves that. What IS consistently true:
real card fields live inside third-party-vendor iframes (VGS Collect, Braintree Hosted
Fields, PayPal Zoid, and presumably Stripe Elements though not confirmed on any site yet),
never as same-origin `<input>`s directly on the host page. **Checking iframe `src` for
`js.stripe.com`, `braintreegateway.com`, `verygoodvault.com`, or `paypal.com`/a Zoid
component name is a reasonable first move to identify the vendor** — but the field count,
nesting depth, and exact `title`/`id` attributes are NOT predictable from the vendor alone
and need live verification every time.

**Also confirmed universal so far, across all four sites: expiration renders as a single
combined "MM/YY" field, never separate month/year inputs.** Worth trusting as a prior for a
new site, though still worth a quick confirm rather than assuming blind.

**Important operational catch, confirmed the hard way on Uber Eats:** page-JS inspection
(`document.querySelectorAll('iframe')`, reading `.contentDocument`) can only ever see the
*outermost* frame's own attributes — reading INSIDE any cross-origin iframe throws
`SecurityError`, full stop, no matter how many levels deep the real fields are. Uber's
first pass this way only turned up the wrapper iframe and left the actual field selectors
unconfirmed (correctly left blank rather than guessed — see git history on that entry).
Getting the real per-field selectors required a **separate, throwaway local Chromium
launched with `--remote-debugging-port`, driven by a standalone Playwright script over
`connectOverCDP`** — no LLM API involved, just Playwright's normal CDP-level access, which
crosses cross-origin iframe boundaries the same way real DevTools does. That's the same
mechanism `tools.js` uses at runtime, so this is a legitimate rehearsal of it, not a
workaround. Expect to need this same throwaway-Chromium technique for any site whose card
form is nested more than one iframe deep.

## Practical implication for adding a new site

1. Don't pre-map speculatively. Map a site's `payment` category lazily, right before it's
   actually needed for a real task — see `siteMaps.js`'s header comment.
2. `account-login` forms are usually mappable solo (no human needed) — most sites' login
   page is reachable anonymously. Do these opportunistically.
3. `payment` forms need a human to sign in first, every time, no exceptions found so far.
   Once signed in, Claude can do the DOM inspection and selector-writing alone — the human's
   part is just the one login action.
4. Start by fingerprinting the vendor: check iframe `src` for `js.stripe.com`,
   `braintreegateway.com`, `verygoodvault.com`, a PayPal/Zoid component name, or similar
   known PCI-hosted-fields providers — but do NOT assume the shape (field count, one-iframe
   vs. many, nesting depth) from the vendor name alone; Grubhub proved that wrong. Always
   verify live.
5. If page-JS inspection only reveals an outer wrapper iframe and nothing inside it, that's
   expected for a nested (page → first-party wrapper → third-party vendor) architecture,
   not a dead end — switch to the throwaway-Chromium + Playwright/CDP technique above
   rather than guessing the inner selectors.
6. `tools.js`'s `resolveRoot` supports a `frame` selector as a single string (one level) or
   an array of strings (a chain, for fields nested inside more than one iframe) — use the
   array form for anything shaped like Uber Eats.
7. If a company has multiple products/sites (Uber Eats + Uber rides, etc.), check whether a
   sister site reuses the same payments infra before doing a full independent
   investigation — it sometimes does (confirmed on Uber), and confirming is cheap. Never
   assume it without checking, and never key a single `siteMaps.js` entry under a domain
   broader than what's actually verified — `siteKeyFromUrl` only strips `www.`/`m.`
   prefixes, not arbitrary subdomains (e.g. `wallet.uber.com` vs. `www.uber.com`), so a
   sister product living on a different host needs its own entry even if the underlying
   integration is identical.
8. Skip the "browse first in a normal tab" step entirely — start every new site directly in
   a fresh throwaway Chromium (`--remote-debugging-port`), the same one used for the
   real per-field inspection. Confirmed no downside to doing this from the very first
   navigation, and it avoids re-doing exploration in a browser you'll have to abandon
   anyway once a human needs to sign in.
9. Before killing the throwaway Chromium and deleting its profile at the end of a site's
   investigation, sign out via the site's own UI first. Deleting the local profile only
   removes cookies on this machine — it does NOT invalidate the session server-side; signing
   out does. Don't skip this step just because the profile is about to be deleted anyway.
9. Expect at least one required-personal-data field (phone number, email, etc.) somewhere
   in a real checkout flow, even after sign-in — confirmed on Grubhub (address form
   required a phone number to proceed). That still counts as "entering personal data into a
   form" and needs the human to type it themselves, same as the sign-in step; don't fill it
   in even though the account is already authenticated and the rest of the form is
   pre-filled by the site itself.
