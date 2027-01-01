# Scanaki 3.1 delivery plan

Use the Chaiiwala guest journey as a reference for browsing, product choices
and price feedback. Preserve direct guest access, QR assignment, scoped order
ownership, kitchen release and server-authoritative prices. Do not enable
ordering or contact customers as part of a release test.

Each numbered release must pass protected CI, deploy to scanaki-home, then
pass its public browser checks and home health checks before the next starts.
Use synthetic data for transactions. Record the revision, scope and failures.
Keep the last working version available and stop on a failed deployment.

1. Discovery. Photo category grid, responsive browsing and search. Check
   narrow and desktop layouts, category selection, All, search and paused menus.
2. Variants. Group compatible measures without replacing product IDs. Check
   wine, pint/half, single items, paid extras and independent basket lines.
3. Product information. Use venue photos, descriptions, dietary and allergen
   evidence. Check absent, reviewed and unreviewed states without guessing.
4. Checkout. Improve basket editing, table confirmation, optional contact and
   payment handoff. Check duplicates, payment failure and guest isolation.
5. Tracking. Make preparation, collection, stale data and rescan clear. Check
   both pickup locations, reconnection and duplicate notification suppression.
6. Merchandising. Surface real offers and appropriate extras. Check unavailable
   products, price changes, no fabricated popularity and no automatic additions.
7. Branding. Owner-controlled identity, imagery and accessible colour choices.
   Test two isolated tenants, defaults and fallback branding.
8. Returning guests. Optional loyalty, repeat ordering and social sign-in.
   Retain guest checkout. Check fresh pricing, unavailable items, privacy,
   disabled providers and account isolation. Provider sign-in requires issued
   OAuth credentials. Never transfer order access based on a public QR alone.

Venue sign-off remains separate: approved photos, menu and allergens, Stripe,
SMS phone, physical print/cut, NFC, on-site Wi-Fi and staff rehearsal.
