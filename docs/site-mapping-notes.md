# Notes on mapping new sites into siteMaps.js

Findings from live-verifying DoorDash, Uber Eats, and Instacart (2026) — recorded so this
doesn't get re-investigated from scratch for every new site. Short version: **there is no
shortcut**. Read this before spending time looking for one.

## What we were hoping to find

A shared pattern across sites — a common card-form vendor, a common guest-checkout depth,
anything that would let one investigation cover multiple sites — so that expanding
`siteMaps.js` wouldn't require a full live-verification pass (a human logging into a real
account, Claude inspecting the resulting DOM) for every single site.

## What we actually found

No shortcut exists. Every site differs on both axes that matter:

| Site | Where the guest wall is | Card field architecture (if reached) |
|---|---|---|
| DoorDash | Before checkout starts — step 1 of `/consumer/checkout/` is a forced sign-in/sign-up screen | 4 separate cross-origin iframes, one per field, hosted by a third-party PCI vendor (VGS Collect, `js.verygoodvault.com`) |
| Uber Eats | Mid-checkout — delivery details, delivery options, and even opening "Add payment method" all work as a guest, but the payment iframe itself (`payments.ubereats.com/add`) rejects the unauthenticated session ("Oops, something went wrong", reproducible on retry) | 1 first-party iframe hosting the whole form (not per-field, not third-party) |
| Instacart | Mid-*browse* — a forced email/sign-up modal appears before you can even open a store's cart, with no visible dismiss/X | Unreachable as guest; never got far enough to see it |

Takeaways:

- **Every site needs a real, human-logged-in session to reach real card fields.** Where the
  wall sits varies (browse-time vs. checkout-time vs. payment-step-time), but it's never
  absent. Budget for "someone signs in" as a fixed cost per site, not a one-time cost that
  amortizes.
- **The card-field DOM shape isn't standardized either.** DoorDash needs frame-scoped
  selectors (4 of them, matched by iframe `title`/`src` — see `tools.js`'s `resolveRoot`
  string-selector support). A site using a single first-party iframe (Uber Eats' shape) or a
  same-origin `<input>` (no site confirmed yet, but plausible for smaller retailers) would
  need a different targeting shape each time. Don't assume a new site looks like DoorDash.
- **Guest-reachability is not correlated with company size or category** — food delivery
  (DoorDash, Uber Eats) and grocery delivery (Instacart) each drew the line in a different
  place. Don't predict where a new site's wall is; go find it.

## Practical implication for adding a new site

1. Don't pre-map speculatively. Map a site's `payment` category lazily, right before it's
   actually needed for a real task — see `siteMaps.js`'s header comment.
2. `account-login` forms are usually mappable solo (no human needed) — most sites' login
   page is reachable anonymously. Do these opportunistically.
3. `payment` forms need a human to sign in first, every time, no exceptions found so far.
   Once signed in, Claude can do the DOM inspection and selector-writing alone — the human's
   part is just the one login action.
4. Expect the card-field DOM shape to be different per site. Always inspect
   `document.querySelectorAll('iframe')` and `input` counts on the live page rather than
   reusing a previous site's selector shape.
