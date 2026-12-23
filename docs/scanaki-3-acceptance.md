# Scanaki 3 pilot acceptance

Keep ordering paused until the venue confirms the checklist and rehearsal.
Open Dashboard > Launch checklist with an owner account. This read-only
view checks setup and recent device connections. Refresh after each change.
It cannot confirm a bank payout, physical ticket or received text.

## Reproducible software checks

- Run test_restaurant_onboarding, test_onboarding, test_smart_plaques,
  test_kitchen_first_swipe_print, test_print_agent_recovery, test_print_jobs,
  test_kitchen_feed, test_order_sms, test_owner_finance, test_multi_location_ordering,
  test_guest_session_payments, test_guest_payment_concurrency, test_public_menu_order_response,
  test_menu_rescan_restore, test_session_isolation, test_payment_security,
  test_order_prepay and test_stripe_refund_accounting in disposable PostgreSQL.
- Run back/scripts/pilot_order_load.py inside a network-isolated copy of the
  backend with a fresh empty schema, localhost database scanaki_phase3_test,
  SCANAKI_ISOLATED_TEST_DB=1, PRODUCTION=true, RATE_LIMIT_ENABLED=true and
  RATE_LIMIT_REDIS_URL=memory://. Never point this at a customer database.
  Expect 100 independent, unpaid orders across 38 points, zero kitchen releases.
  This measures API and database behaviour, excluding WAN and payment providers.
- Use a temporary tenant for public browser tests. Verify owner-only checks,
  mobile and desktop navigation, checkout, status, privacy and report export.
  Remove the temporary data before final backup. Never capture customer details.

## Physical acceptance

1. Confirm business details, policy links, menu names, prices, allergens,
   opening hours, room names and who holds each staff role. Set individual credentials.
2. Configure restaurant Stripe test credentials in Settings. Configure the
   tenant webhook for payment_intent.succeeded, payment_intent.processing,
   payment_intent.payment_failed, payment_intent.canceled and charge.refunded.
   Exercise success, decline, cancellation, duplicate notification and refund.
   Reconcile the ledger and check no unpaid order reaches kitchen. Switch to
   live credentials and a separate live signing secret only with the owner.
3. Follow scanaki-3-sms.md for the dedicated phone. Verify consent, no SMS
   without consent, payment confirmation, collection destination and no duplicates.
4. Pair the tablet printer agent to the current venue. Verify audible arrival,
   first swipe prints once, reprint, paper cut, and no extra prints at handover.
   Reboot the tablet and interrupt venue Wi-Fi with permission. Confirm recovery
   and reconcile uncertain jobs before any retry.
5. Scan each physical QR and NFC tag. Pub and lounge collect at the bar,
   rooms at reception. Rehearse a second browser, rescan and staff handover.
6. Verify a fresh encrypted backup and isolated restore. On an approved small
   live charge, confirm payment, notification, collection and refund against
   Stripe and Finance. Confirm support contacts and sign-off before unpausing.

For an incident pause venue ordering, reconcile in-flight orders and payment
intents and retain the home database as authoritative. Use the home release
recovery guide. Never restart the stale VPS writers against old data.
