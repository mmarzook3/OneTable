# Scanaki 3.0 pilot plan

Keep the existing Angular, FastAPI, PostgreSQL, Stripe and Android applications.
Each phase requires its own passing regression checks, a production build,
home-server deployment and a scoped smoke test before advancing. Record the
revision and evidence. Hold the next phase on failure or missing acceptance.
Use synthetic tenants, test payments and an explicitly approved SMS recipient.
Keep Yew Trees ordering paused until venue approval.

## 1. Simple Mode and navigation

Default restaurant staff to Simple Mode. Keep up to six primary sidebar links,
with kitchen and bar accessible from the dashboard. Retain full navigation in
Advanced Mode. Scope preferences by tenant and user in each browser. Preserve
server permissions and module flags. Switching back is the UI rollback.

Gate: check owner and kitchen navigation, mode switching, reload, a separate
identity, disabled modules, mobile layout, translation parity and route guards.

## 2. Customer ordering and payments

Streamline scan, basket, optional phone consent, checkout and tracking. Use
existing session ownership and provider-confirmed settlement. Preserve partial
shared bills and the rule that a prepaid order needs its full balance settled.

Gate: two guests, paid and declined checkout, cancellation, duplicate webhook,
refund, rescan, reconnection and a kitchen queue free of unpaid prepaid orders.

## 3. Kitchen and collection

Use the existing display and print agent. Alert on a newly actionable paid
order. Keep first-swipe printing and manual reprints. Make Preparing, Ready
to collect, collection location and Collected clear on both screens.

Gate: verify sound, status transitions, duplicate events, reprints, reboot,
Wi-Fi recovery and physical ticket and cutter operation on venue hardware.

## 4. Optional SMS

Send opted-in customers payment confirmation and collection details through
the replaceable phone gateway. Deduplicate by order, recipient and event.
Expire stale alerts, limit retries and keep the tracker usable during outages.

Gate: test consent refusal, duplicates, gateway downtime and recovery, and
confirmed receipt on an approved test phone. Keep test SIMs out of production.

## 5. Owner finances

Extend reports with daily and date-filtered sales, discounts, tax, refunds,
net collected, tender breakdown, order count, average value, top items and
export. Show processor fees and payouts only where supported by evidence.

Gate: reconcile exports and screen totals to test ledgers including split
payments, refunds, local midnight and tenant isolation.

## 6. Onboarding and pilot acceptance

Guide the owner through menu, allergen, staff, payment, QR and printer setup.
Retain advanced modules behind existing controls. Check all 38 points at the
venue. Rehearse recovery and train staff on collection, refunds and outages.

Gate: test 100 concurrent order submissions in isolation, Android and iOS
customer journeys, backups and rollback. Require venue approval, permanent
hardware tests and an authorised live payment/refund before opening orders.
