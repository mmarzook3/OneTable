# Scanaki 3 order texts

SMS is optional for automatic prepaid QR orders. Each new order has one
consenting recipient. The server normalises UK mobile numbers, encrypts them
and stores separate payment and collection events. It clears each encrypted
number when that event becomes terminal. Pending consent expires after 24 hours.
Text content contains only the Scanaki order number and payment or pickup state.

## Enabling a permanent device

Use the home backend's private mounted config.env. Set SCANAKI_SMS_TENANT to
the approved venue ID, SCANAKI_SMS_URL to the authenticated HTTPS SMSGate base
URL without /messages, SCANAKI_SMS_USER and SCANAKI_SMS_PASSWORD to dedicated
credentials, and SCANAKI_SMS_SIM to 1 or 2. Use a trusted TLS endpoint on a
private network. Keep the phone's local API off the public internet. Restart
the backend to load configuration. Never commit values or reuse the test SIM.
With settings absent the checkbox is hidden. Removing the tenant setting and
restarting expires outstanding requests. The screen tracker remains available.

## Acceptance and recovery

Use an isolated tenant, test payment and approved recipient before rollout.
Check payment confirmation and both bar and reception pickup wording. Table
service generates no collection text. Never retry uncertain sends manually
without checking the gateway message ID. Accepted means queued by SMSGate.
Confirm receipt separately. Connection failures and HTTP 429 retry at 15, 30
and 60 seconds. Other ambiguous responses stop retries. An interrupted send
becomes uncertain after two minutes. Event age limit is 15 minutes.
Check counts grouped by event and state in order_sms without exporting phone
data. A failed notification must never reverse a payment or stall the kitchen.
