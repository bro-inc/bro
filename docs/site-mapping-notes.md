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
thought — both sites actually mapped so far use the same *category* of architecture:
per-field iframes hosted by a dedicated third-party PCI vendor, not same-origin `<input>`s.

| Site | Card-field architecture |
|---|---|
| DoorDash | Flat: page → 4 separate VGS Collect (`js.verygoodvault.com`) iframes, one per field |
| Uber Eats | Nested one level deeper: page → Uber's own first-party wrapper iframe (title "Uber - Payment Selection") → 4 separate Braintree Hosted Fields iframes inside *that*, one per field |

Both are "one iframe per sensitive field, from a known PCI vendor" — VGS Collect and
Braintree Hosted Fields are both real, common, googleable products. **A new site's card
form showing up as a Stripe Elements, Braintree Hosted Fields, or VGS Collect iframe set
should be treated as the expected case, not a surprise** — checking for those vendor
signatures first (iframe `src` containing `js.stripe.com`, `braintreegateway.com`, or
`verygoodvault.com`) is a reasonable first move. What still isn't predictable: how many
iframes, how deep they're nested, and their exact `title`/`id` attributes — those need
live verification every time regardless.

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
   `braintreegateway.com`, `verygoodvault.com`, or similar known PCI-hosted-fields
   providers — the field count and rough shape (one iframe per sensitive field) is a
   reasonable prior, but the exact selectors and nesting depth are not; always verify live.
5. If page-JS inspection only reveals an outer wrapper iframe and nothing inside it, that's
   expected for a nested (page → first-party wrapper → third-party vendor) architecture,
   not a dead end — switch to the throwaway-Chromium + Playwright/CDP technique above
   rather than guessing the inner selectors.
6. `tools.js`'s `resolveRoot` supports a `frame` selector as a single string (one level) or
   an array of strings (a chain, for fields nested inside more than one iframe) — use the
   array form for anything shaped like Uber Eats.
