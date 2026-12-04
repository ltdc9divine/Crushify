# Payment and Entitlement Flow

**Status:** Local integration coverage exercises synthetic settlement. Vercel Preview has opt-in SePay Test and manual bank-transfer paths. Source also contains a dedicated Production TEST-only checkout, signed-webhook, fulfillment, and publication path restricted to allowlisted accounts and immutable test orders; its credentials, Production schema/ledger, provider Sandbox, and deployment are **NOT VERIFIED**. SePay Live, ordinary Production orders, and real customer fulfillment remain disabled.
**Provider:** Local `mock`, `sepay-test`, and `manual-bank-transfer` modes and explicitly gated Preview SePay Test/manual transfer paths are implemented. SePay Live checkout/settlement is not implemented.

## Runtime payment policy

| Runtime | Selected provider/mode | Order and settlement behavior |
|---|---|---|
| Production | Disabled by default; dedicated TEST-only SePay path when explicitly configured | Requires `PRODUCTION_TEST_MODE_ENABLED=true`, the dedicated `PRODUCTION_TEST_SEPAY_*` configuration, `PRODUCTION_TEST_ALLOWED_EMAILS`, valid Production database settings, and migration 0025. Only `is_test_order=1` orders can settle, fulfill, or publish. No bank QR or transferable bank details are returned; pending test orders show Dashboard Test-mode simulation instructions, amount, and reference. Ordinary orders and Live payment remain disabled. Remote configuration/schema/Sandbox execution are **NOT VERIFIED**. |
| Vercel Preview / staging | Disabled by default; SePay Test or manual bank transfer after explicit opt-in | Requires `PREVIEW_CUSTOMER_FLOW_ENABLED=true` and the complete isolated Preview database, email, allowlist, lifecycle, and payment-mode-specific configuration. Cloudinary and `PREVIEW_ASSET_UPLOADS_ENABLED=true` are required only for uploaded-media operations. SePay Test requires Preview webhook/bank settings. Manual transfer requires separate Preview bank details and admin allowlisting; an admin must verify the actual received funds before confirming. Configuration and deployment remain **NOT VERIFIED**. Preview mock settlement is not supported. |
| Local development | `mock`, `sepay-test`, or `manual-bank-transfer` | Local integration uses disposable D1 and synthetic details. Manual confirmation is an admin action; it does not connect to a bank. Mock mode emits no bank instructions. |
| Unknown / ambiguous | No provider | Payment creation, SePay verification, reconciliation, and fulfillment fail closed. |

With the Preview opt-in disabled, customer authentication, order creation, settlement, and fulfillment are disabled. The Preview payment mode is exclusively either SePay Test or manual transfer; the two configurations cannot be mixed. Manual transfer is not automatic payment: an authenticated, CSRF-protected admin confirms a pending order only after checking the actual bank receipt. There is no customer-facing mark-paid route. This describes source behavior only and does not establish that Preview resources or a real transfer have been configured.

## 1. Authority model

- Browser may request a checkout for a catalog SKU/design revision; it cannot set price, currency, discount amount, entitlement, `PAID`, or fulfillment state.
- `src/product-catalog.ts` is the authoritative standard catalog: 59,000 VND includes the first month, each additional month costs 10,000 VND, and Lifetime is a single 199,000 VND package. Catalog availability is separate from runtime checkout authorization; Production order creation requires the dedicated TEST-only gate and an allowlisted account, while Preview requires its complete explicit opt-in. Browser-supplied prices are rejected.
- The server accepts a positive integer month count or Lifetime, recalculates the total, and stores the complete pricing-policy snapshot with the order items. Historical orders without this snapshot continue to use their persisted totals and are never repriced.
- Order references (`CRF...`) and payment references (`CRP...`) are separate random values. SePay uses the payment reference for webhook matching; manual transfer instructions use the unique order reference.
- In `mock` mode, no QR or bank instructions are emitted. In `sepay-test` mode, an owner-scoped QR and transfer details are returned only from settings scoped to that runtime: local Test-mode settings for local development or Preview-scoped Test-mode settings behind the complete Preview gate.
- `sepay-test` is the SePay **Webhook Test mode** flow, not a hosted Payment Gateway checkout: a simulated transaction in the SePay Test-mode Dashboard sends the signed webhook. The transfer QR is a VietQR image URL and must only use isolated Test-mode account details; never make a real transfer during Preview QA. The separate SePay API v2 Sandbox integration is observation-only and cannot settle orders.
- Preview and Production TEST orders use SePay only when their distinct environment gates and complete required configurations validate. Test orders are persisted with an immutable marker and settlement requires verified `SEPAY` webhook evidence; API observations do not satisfy that requirement. Production TEST settlement only matches test-marked orders. Client-supplied provider or test-mode values are rejected.
- Manual transfer orders use the distinct `MANUAL_BANK_TRANSFER` provider and remain `PENDING` until an allowlisted admin submits a CSRF-protected confirmation. The server requires the exact persisted amount/currency, unexpired pending order, consistent price snapshot, and a unique optional transaction reference. A durable, immutable confirmation record is the settlement evidence; the admin attestation is not a bank API reconciliation. Repeat submissions are idempotent and do not duplicate fulfillment.
- Only a valid HMAC-signed webhook with fresh timestamp, unique transaction, exact payment reference, incoming transfer, receiving account and exact amount can mark a pending payment/order successful. Settlement is recorded as `VERIFIED` evidence in `payment_settlement_evidence`; that evidence, not a webhook delivery acknowledgment, is authoritative for fulfillment/publication.
- A webhook event ID is a delivery/event identity; the SePay transaction ID is stored separately as evidence identity. They currently have the same value in the supported webhook payload, but code and schema do not treat them as interchangeable. SePay API v2 UUIDs are stored in the separate `sepay_api_observations` table, not in `payment_settlement_evidence` or legacy `provider_payment_id`. API observations cannot authorize settlement, fulfillment, or publication.
- The browser return URL is UX only. It displays “processing/confirmed” based on a server read; never fulfills directly from a query parameter or client callback.

## 2. Self-service state machine

```text
Design DRAFT ── valid save ──> DRAFT revision N
     │
     └── checkout request ──> Order AWAITING_PAYMENT + Payment PENDING
                                  ├── signed SePay webhook ──> Payment SUCCEEDED + Order PAID
                                  └── verified admin transfer ──> Payment SUCCEEDED + Order PAID
```

Failure, mismatch, cancellation or expiry never grants entitlement. Mismatch/late/unmatched signed events are stored for manual review. The persisted base schema has review flags rather than new `MANUAL_REVIEW` enum values; the API exposes an effective `MANUAL_REVIEW` status. Production fulfillment and publication mutations are permitted only for verified test orders while the dedicated TEST gate is valid; ordinary Production orders remain denied.

After a verified settlement, fulfillment is a separate durable state machine: `PENDING → PROCESSING → COMPLETED`, with retryable failures recorded as `FAILED` and exhausted retries as `MANUAL_REVIEW`. Payment success is not rolled back when fulfillment fails. Jobs are eligible only while a matching, non-revoked settlement evidence row and the successful payment/order state remain valid. Missing, revoked, mismatched, or review-required evidence fails closed.

### Publication gate

The publication API rechecks order/design/customer consistency, `SELF_SERVICE` and paid order state, successful payment state, verified settlement evidence, amount/currency equality, the purchased template/schema version, and active renderer before publishing and on recipient reads. Legacy payments continue only when migration 0015 backfills sufficient evidence; unverified legacy payments remain blocked for manual review. Publication mutations require local test mode, the explicit Preview gate, or the dedicated Production TEST gate with a test-marked order. A disabled runtime returns `PUBLICATION_DISABLED`.

Each template has a server-validated draft/preview adapter in the shared customer editor, and the same checkout UI can review drafts and track an authenticated order. Checkout displays catalog prices, but order creation requires the separate runtime `checkout_enabled` capability. Production requires the dedicated TEST-only configuration and allowlist; local tests and the synthetic Production adapter test do not verify remote Production state, SePay Sandbox, or deployment behavior.

## 3. Local order creation

1. Require an authorized local test runtime, customer session and CSRF. SePay Test secrets are required only for `sepay-test`; manual mode requires the receiving-bank details and a separate admin confirmation.
2. Require an owned DRAFT design for one of the five standard templates and an active template/version.
3. Load the price policy and catalog-enabled state. Monthly total is 59,000 + max(0, months - 1) × 10,000 VND; Lifetime is exactly 199,000 VND, not the base price plus a separate Lifetime charge.
4. The server validates the chosen term, recalculates the amount, and writes the order, line items and pending payment through the shared database batch. Client price fields are rejected. The immutable snapshot records template, duration type/months, included and additional months, monthly rate, hosting charge or Lifetime price, total, currency, policy version and calculation time.
5. Return owner-scoped instructions only when the selected provider is configured. SePay Test orders expire after 15 minutes; manual transfer orders expire after 24 hours. Manual transfers do not generate or display a payment QR.

`GET /checkout/?design_id=...` is a shared checkout and status view. It requires the existing authenticated customer session, displays a dynamic month input, itemized price and Lifetime disclaimer. The submit button remains disabled unless the runtime explicitly enables checkout. Production can enable only the allowlisted TEST-only path; a pending test order displays the Dashboard simulation steps and exact event values but no bank QR/details. Order status remains owner-scoped. The view does not publish or create an entitlement itself.

### Storage renewal

Renewal orders snapshot the selected server-priced storage plan and do not require an active template price; the standard renewal price is 10,000 VND per renewed month. The initial-purchase `/catalog` prices include the template price, while `/storage-plans` reports renewal charges only. Lifetime upgrades are not offered through renewal because no separate upgrade price is defined. A renewal before expiry extends from the current expiry using calendar-month arithmetic. A renewal after expiry but before the retention deadline starts at the confirmed payment time, then republishes the same publication with its original slug. Lifetime entitlements have `status=LIFETIME` and `expires_at=NULL`, cannot be renewed, and are explicitly excluded from scheduled expiration and retention cleanup while that entitlement remains active. A `NULL` expiration alone is not treated as proof of Lifetime. Renewal fulfillment uses lifecycle compare-and-swap and order idempotency so a stale concurrent attempt is retryable without losing an extension or duplicating entitlement history.

## 4. Webhook and idempotency

- Require `Content-Type: application/json`, a body no larger than 64 KiB, and valid UTF-8. Verify `X-SePay-Signature` (`sha256=<hex>`) over the exact raw body with `X-SePay-Timestamp`; reject timestamps outside ±300 seconds before JSON parsing.
- Insert unique `(provider,event_id)` and minimized recovery JSON plus the exact raw-body hash before processing. Store processing attempts/time, provider transaction ID, order reference and expected/actual amount for review. Duplicate transaction IDs are also unique on `(provider,provider_payment_id)` in `payments`.
- Match `code` exactly to the generated `CRP` payment reference; require `transferType=in`, configured receiving account, exact integer `transferAmount`, pending payment/order, and unexpired order.
- In the same atomic database batch, insert `SEPAY_WEBHOOK` settlement evidence, transition payment/order state, and mark the webhook event processed. A unique `(provider, evidence_source, source_transaction_id)` key makes retries idempotent while allowing a webhook and an API observation to be stored as separate evidence sources. A transaction already attached to another payment cannot be reassigned; conflict leaves the payment unsettled and the event in manual review.
- Evidence stores the verified amount/currency, timestamp and payload hash, not the webhook's full receiving account number. `receiving_bank_account_id` remains nullable until a stable, non-sensitive provider account identifier is available.
- Use conditional database updates and atomic batches so simultaneous identical webhooks do not grant twice. A verified mismatch/unmatched/late event is retained as `MANUAL_REVIEW`; never mark paid from the return URL. A repeated provider transaction ID with a different payload is reviewed and cannot settle a second order.
- SePay must receive HTTP 200/201 with `{"success":true}` after durable processing. Storage/processing failure returns an error so configured provider retry can retry. Persisted `RECEIVED` events are idempotently reprocessed on retry. Fulfillment claims use durable leases with fencing tokens; retry delay starts at 30 seconds, doubles to one hour, and stops after eight attempts in `MANUAL_REVIEW`. Legacy Cloudflare Worker code retains bounded recovery and publication lifecycle logic; both Wrangler Cron triggers are disabled in source. `vercel.json` declares a daily Production Cron for lifecycle handling; deployed schedule behavior is **NOT VERIFIED**. No SePay API scan Cron exists.
- The SePay webhook route is enabled for local test modes and for Preview only when the complete explicit SePay Test-mode opt-in validates. Pending-event recovery can be invoked through the protected Preview lifecycle operation; Preview has no automatic lifecycle Cron. No deployed Preview operation or Sandbox transaction is verified.
- SePay signatures are verified against the exact raw request bytes before JSON parsing. New webhook rows retain only the recovery fields (provider event ID, receiving account number, payment reference, transfer direction and amount) while their outcome is `RECEIVED`; unrelated provider fields are not persisted. A terminal outcome clears `raw_payload` to `{}` while retaining the raw-body hash, event/transaction identity, review details and verified settlement evidence. Unmatched payment references are copied into `review_reason` before terminal payload clearing. Existing rows are not retroactively changed.
- No time-based retention period is configured for pending recovery payloads or normalized payment audit evidence. Owner policy is still required for stuck `RECEIVED` events and for any future cleanup of historical records; no age-based deletion is performed.

## 5. Custom project payments

- An accepted quote creates a **deposit** order for exact quoted deposit amount. It cannot be edited after customer acceptance.
- Verified deposit changes project from `QUOTED` to `DEPOSIT_PAID`; admin can then start work.
- Preview approval creates the **balance** order from the accepted quote snapshot (or a new accepted quote for approved scope changes).
- Verified balance changes project to `DELIVERED` only after deliverables are ready. Do not treat a deposit as full payment.
- Additional work beyond quote requires a new/versioned quote and customer acceptance before work/charge.

The workflow and guards are detailed in [CUSTOM_DESIGN_WORKFLOW.md](../business/CUSTOM_DESIGN_WORKFLOW.md).

## 6. Coupons, refunds and reconciliation

- Coupons, refunds, admin actions and custom deposit/balance payments are not implemented.
- Migration 0015 backfills only legacy payments with a matching `PROCESSED` webhook and order reference, transaction ID, amount/currency, timestamp, payload hash, and consistent successful payment/order state with no review or contradictory event. It does not change order/payment states or trigger fulfillment. Missing or ambiguous records remain blocked and require operator investigation; no admin review UI exists.
- An observation-only SePay API v2 client, additive migration 0016, and durable paginated scan/cursor service are implemented. A protected Preview-only manual trigger exists at `POST /api/ops/staging/sepay-reconciliation`; it requires the full Preview reconciliation configuration, including an enable flag, Sandbox API token, bank-account UUID, start timestamp, and distinct operator secret. Whether any such credentials are configured or a scan has run is **NOT VERIFIED**. There is no SePay scan Cron, and Production API v2 reconciliation is not enabled. The scan is bounded and stores observations only. API observations alone cannot authorize settlement or fulfillment, create settlement evidence, or authorize publication. The only settlement authorization path is a valid, processed SePay webhook that creates matching `VERIFIED` `SEPAY_WEBHOOK` evidence. A webhook `success` response acknowledges delivery; it is not itself settlement evidence. Production webhook settlement is restricted to the dedicated TEST-only path described above.
- Reserve/redemption strategy must avoid concurrent oversubscription. Count redemption once under idempotent transaction and release reservation on expiry/failure if using reservations.
- Refund is a provider operation initiated by authorized server/admin; store refund reference/events, never mark refunded just because frontend asked.
- Reconcile pending payments on schedule or manually; compare local orders with provider settlement/export and report amount/currency/reference mismatches.
- Log actor, reason, provider transaction and old/new state for admin payment actions.

## 7. Launch checklist

- Contract test provider sandbox signatures, replay, duplicate/out-of-order events, amount mismatch, timeout, refund and webhook retries.
- Configure separate test/live keys and webhook secrets per environment; keep them only in the selected host's server-side secret store.
- Verify provider business onboarding, VND settlement support, fees, payout delays, dispute/refund flow, invoice/tax rules and terms.
- Build support runbook for “charged, not published”, “pending”, refund and custom deposit/balance cases.
- Keep Production TEST mode disabled until the owner approves and verifies the isolated Sandbox account, allowlist, Production database identity and migration ledger, support/recovery controls, and deployed behavior. This path is not Live payment or authorization for real customer fulfillment. Live mode remains disabled pending separate implementation and go-live approval.
