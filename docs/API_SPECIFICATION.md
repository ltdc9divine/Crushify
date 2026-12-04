# Crushify API Specification

**Status:** proposed full-product contract with local synthetic flows, a gated Vercel Preview path, and a dedicated Production TEST-only order/webhook/fulfillment/publication path. Production TEST configuration, database schema/ledger, SePay Sandbox, and deployment have not been externally verified. No Live payment or real customer fulfillment is authorized.
**Base path:** `/api/v1`. JSON over HTTPS. Public gift reads are separate from private customer APIs.

## 1. Common contract

- Require `Content-Type: application/json` for JSON writes, except binary upload routes.
- Require authenticated customer session for all private design/order/project operations. Scope every query by authenticated `customer_id`.
- Require `Idempotency-Key` for create checkout, order, quote acceptance, and other retryable mutation operations.
- Responses include `request_id`; errors use `{ "error": { "code": "...", "message": "...", "fields": {} }, "request_id": "..." }`.
- Stable codes include `VALIDATION_ERROR`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `RATE_LIMITED`, `PAYMENT_PENDING`, `UPLOAD_REJECTED`, and `INTERNAL_ERROR`. Never return provider secrets or stack traces.
- Validate allowed fields, template schema version, maximum lengths/counts and byte-size limits server-side. Ignore/reject client price, paid state, owner ID and role fields.

## 2. Route catalog

The first route table is a proposed full-product contract. Many rows describe future or planned capabilities; implementation status is determined by the **Current local implementation** subsection below and must not be inferred from this catalog alone.

| Method / path | Access | Purpose and result |
|---|---|---|
| `GET /catalog/templates` | Public | Active template IDs, published schema/renderer versions and purchasable package display info. |
| `GET /templates/{templateId}/versions/{schemaVersion}` | Public | Defaults/editor metadata permitted for client authoring; no private data. |
| `POST /customers/session` | Public, rate-limited | Request an email magic link; generic response prevents account enumeration. The return path is restricted to supported template editors or `/account/websites/`. |
| `POST /customers/session/verify` | Public, rate-limited | Consume one-time token and create secure session cookie. |
| `DELETE /customers/session` | Customer | Revoke current session. |
| `GET /customers/me` | Customer | Minimal profile and entitlements. |
| `POST /designs` | Customer | Create a draft for a supported active template/version; returns opaque design ID and revision. |
| `GET /designs/{designId}` | Owner | Retrieve draft and asset references for the owner only. |
| `PUT /designs/{designId}` | Owner | Save validated JSON with `If-Match`/expected revision; returns incremented revision or `409 CONFLICT`. |
| `POST /designs/{designId}/preview-token` | Owner | Issue short-lived, scoped, high-entropy preview capability. |
| `GET /preview/{token}` | Token | Render an unpublished design; no index/cache, short expiry, revocable. |
| `POST /uploads` | Customer | Create upload session for a private image; returns asset ID and short-lived upload instruction. |
| `PUT /uploads/{assetId}/content` | Upload capability | Receive bytes through Worker, or use a short-lived signed R2 PUT URL if its signing/finalization flow is implemented. |
| `POST /uploads/{assetId}/complete` | Owner | Verify R2 object exists, size/checksum/type and image decode; mark ready or reject. |
| `DELETE /assets/{assetId}` | Owner | Mark deletion pending; asynchronous R2 deletion and audit. |
| `POST /orders` | Customer | Create order from server-selected SKU and design revision; price never comes from client. |
| `POST /orders/{orderId}/checkout` | Owner | Create provider checkout/payment attempt; return provider URL and expiry. |
| `GET /orders/{orderId}` | Owner | Read order/payment summary; never accept state mutation from client. |
| `POST /webhooks/payments/{provider}` | Provider signature | Verify raw-body signature, record unique provider event, idempotently update payment/order/project. |
| `POST /custom-projects` | Customer | Submit inquiry/brief and optional existing design/assets. |
| `GET /custom-projects/{projectId}` | Owner | View own project, current quote, permitted preview and event summary. |
| `POST /custom-projects/{projectId}/quotes/{quoteId}/accept` | Owner | Accept an unexpired issued quote; creates deposit order idempotently. |
| `POST /custom-projects/{projectId}/revisions` | Owner | Request a revision against preview-ready work; enforce quote's included rounds/scope. |
| `GET /p/{slug}` | Public | Serve the publication shell; the shell loads the allowlisted renderer payload from the publication API. |

### Implemented admin API

The current application admin boundary requires an authenticated customer session and an exact server-side `ADMIN_EMAILS` allowlist. Mutation routes also require CSRF validation. Implemented routes include:

- `GET /api/v1/admin/operations`: environment-scoped operations snapshot.
- `PATCH /api/v1/admin/custom-design/requests/{requestId}`: review or request information on a custom-design request.
- `POST /api/v1/admin/orders/{orderId}/manual-payment-confirmation`: confirm an eligible manual-bank-transfer payment.
- `POST /api/v1/admin/fulfillments/recover`: run bounded audited fulfillment recovery.
- `POST /api/v1/admin/publication-derivatives/reconcile`: run bounded publication-derivative reconciliation.

These handlers enforce session, allowlist, CSRF, ownership, amount, lifecycle and media guards. They do not add Cloudflare Access, roles, MFA or an external identity provider. Cloudflare Access and step-up/MFA remain future hardening options, not current API behavior.

## 3. Example payloads

Create draft:

```json
{
  "template_id": "love-letter",
  "schema_version": 1,
  "data": { "from": "Minh", "to": "Linh", "message": "..." }
}
```

Save design:

```json
{
  "expected_revision": 4,
  "schema_version": 1,
  "data": { "from": "Minh", "to": "Linh", "message": "..." },
  "asset_ids": ["opaque-asset-id"]
}
```

Create order:

```json
{
  "sku": "template.standard",
  "design_id": "opaque-design-id",
  "design_revision": 5,
  "coupon_code": "optional"
}
```

No client field for `amount`, `currency` authority, `paid`, `customer_id`, `order.status`, or `role` is accepted.

## 4. Webhook processing contract

1. Read exact raw request bytes; enforce content-size limit.
2. Validate provider signature/timestamp using the provider's official verifier and secret.
3. Parse only after signature validation; insert `(provider,event_id)` under a unique constraint.
4. Compare provider transaction, amount, currency, merchant/account, and expected order/payment reference to server state.
5. Apply an allowed state transition atomically; duplicate event returns success without duplicate fulfillment.
6. Persist a redacted event outcome and enqueue/retry fulfillment separately. Alert on invalid signature, mismatch, repeated processing failure, or reconciliation backlog.

## 5. Pagination, rate and privacy

- Cursor pagination (`created_at,id`) and bounded `limit`; never unbounded collection reads.
- Apply per-IP and per-account throttles to login, design writes, upload creation/finalization, checkout and custom inquiries. Webhook limits are provider-aware.
- Avoid public endpoints for drafts, assets, design IDs, customer lookup, or order lookup.
- Return non-enumerable 404 for resources not owned by the caller.
- Gift route exposes only published content explicitly intended for the recipient; no customer email/order/payment/brief data.

## 6. Compatibility and rollout

Keep the present static pages usable while progressively calling the API. Introduce a browser adapter interface (`loadDraft`, `saveDraft`, `uploadAsset`, `createPreview`, `createCheckout`, `publishStatus`) and retain current local-only behavior until each endpoint is ready. API and template schema versions must be explicit; see [TEMPLATE_ENGINE.md](templates/TEMPLATE_ENGINE.md).

The database adapter refactor does not change the existing Our Universe request/response contract. Cloudflare remains the current HTTP runtime until a separately tested Vercel development adapter is added.

## 7. Current local implementation

The following routes are implemented in the local Worker. Local integration tests use Wrangler D1/R2 emulation; no staging Worker, remote migration, or R2 bucket has been deployed:

| Method / path | Access | Implemented behavior |
|---|---|---|
| `POST /customers/session` | Public, rate-limited | Request a one-time email link; local adapter writes the link to the Wrangler console only. Its validated return path supports the five template editors and `/account/websites/`. |
| `POST /customers/session/verify` | Public | Consume a hashed, expiring, one-time token and set session/CSRF cookies. |
| `DELETE /customers/session` | Customer + CSRF | Revoke the current session. |
| `GET /customers/me` | Customer | Return minimal account data and CSRF token. |
| `GET /catalog` | Public | Return the five standard products, the centralized monthly/Lifetime price policy, and whether checkout is enabled. |
| `GET /storage-plans` | Public | Return standard renewal charges (10,000 VND per month), availability, and runtime checkout capability. |
| `POST /designs` | Customer + CSRF | Create a draft for one of the five supported template/schema versions. |
| `GET /designs/{designId}` | Owner | Read the private draft. Non-owners receive 404. |
| `PUT /designs/{designId}` | Owner + CSRF | Validate and save the draft using `expected_revision`; stale writes return 409. |
| `DELETE /designs/{designId}` | Owner + CSRF | Start the design deletion workflow and remove its private media. |
| `POST /designs/{designId}/preview` | Owner + CSRF | Create a short-lived, revocable preview capability. |
| `GET /previews` | Preview bearer token | Read the preview; token is sent in the Authorization header. |
| `POST /assets/upload-url` | Customer + CSRF | Create an opaque upload capability for a private image. |
| `PUT /assets/{assetId}/content` | Upload capability | Validate PNG/JPEG signature, dimensions and size, then stream to the configured private storage provider. |
| `POST /assets/{assetId}/complete` | Owner + CSRF | Recheck stored object size, type, digest and dimensions before marking it ready. |
| `GET /assets/{assetId}` | Owner | Read private media through the selected API runtime. |
| `DELETE /assets/{assetId}` | Owner + CSRF | Delete unreferenced private media. |
| `POST /orders` | Customer + CSRF + `Idempotency-Key` | Create a local test order from an owned draft and an available server-priced hosting duration; client amounts are rejected. |
| `GET /orders` | Customer | List up to 50 own self-service orders. |
| `GET /orders/{orderId}` / `GET /orders/{orderId}/status` | Owner | Read own order and payment status; ownership failures return 404. |
| `POST /payments/sepay/webhook` | SePay HMAC-SHA256 | Verify raw-body signature and ±300-second timestamp, persist event, then process idempotently or mark for manual review. |
| `GET /publications` | Owner | List the customer's websites for the local dashboard. |
| `POST /publications` | Owner + CSRF, local-test only | Create a paid-order-eligible publication snapshot and record explicit asset consent. |
| `GET /publications/{publicationId}` | Owner, local-test only | Read publication status and lifecycle revision. |
| `GET /publications/{publicationId}/qr.svg` | Owner, published only | Generate a private, no-store QR image containing only the canonical public website URL; unavailable or non-owned publications return 404. |
| `PATCH /publications/{publicationId}` | Owner + CSRF, local-test only | Update an unpublished snapshot to an eligible design revision. |
| `POST /publications/{publicationId}/publish` / `/republish` | Owner + CSRF, local-test only | Recheck payment evidence and publish the snapshot. |
| `POST /publications/{publicationId}/unpublish` / `/revoke` | Owner + CSRF, local-test only | Deny recipient reads and revoke the public URL. |
| `POST /publications/{publicationId}/assets/{assetId}/consent` | Owner + CSRF, local-test only | Withdraw consent for a specific public media derivative. |
| `GET /publications/{slug}` | Public bearer URL | Return safe template data only while payment, publication, renderer, and consent checks pass. |
| `GET /publications/{slug}/assets/{assetId}` | Public bearer URL | Read a consented, publication-specific derivative. |
| `GET /p/{slug}` | Public | Serve the recipient shell; Vercel includes a rewrite for this route. |

`GET /previews/assets/{assetId}` serves media only with the preview bearer. The Worker selects one private storage adapter; Vercel uses Cloudinary or local-test-only mock storage. `src/product-catalog.ts` defines the approved policy for all five standard templates: 59,000 VND including the first hosting month, 10,000 VND per additional month, and 199,000 VND total for Lifetime. The public catalog exposes these approved prices independently of runtime checkout authorization. Production checkout is disabled by default; only the fully gated `PRODUCTION_TEST_*` configuration can enable allowlisted test orders, and those orders are durably marked and isolated from ordinary orders. Production TEST returns no bank QR or transferable bank details; pending test orders receive non-transferable Dashboard Test-mode simulation steps. Preview checkout is disabled by default and requires its separate explicit gate. Production TEST configuration, remote schema/ledger, and provider Sandbox remain unverified. No Live checkout, real customer fulfillment, refund flow, custom-project payment, or admin reconciliation exists. See [SEPAY_SETUP.md](payments/SEPAY_SETUP.md), [PUBLICATION_AND_DELIVERY.md](templates/PUBLICATION_AND_DELIVERY.md), and [SECURITY_PLAN.md](SECURITY_PLAN.md).

### Implemented local order contract

Create order with `POST /api/v1/orders`, an owner session, CSRF token, and `Idempotency-Key` header (16–128 ASCII letters/digits/period/underscore/colon/hyphen):

```json
{
  "design_id": "owned-draft-uuid",
  "duration_type": "monthly",
  "hosting_months": 3,
  "asset_consents": []
}
```

For Lifetime, send `"duration_type": "lifetime"` and omit `hosting_months` or set it to `null`. The legacy `storage_plan_id` form remains accepted for local fixture/renewal compatibility. The server accepts no price or currency fields, validates the term and standard template, and calculates integer VND amounts from the current centralized policy. Monthly totals are 59,000 + max(0, months - 1) × 10,000; Lifetime is exactly 199,000. There is no maximum hosting term beyond safe-integer and valid-total checks. Each order stores and returns an immutable pricing snapshot with template, duration, component amounts, currency, policy version, and calculation timestamp; older orders without that snapshot continue to use their persisted order/payment amounts and are not recalculated. Orders expire after 15 minutes. A retry with the same key and payload returns the same order; conflicting reuse returns 409. `GET /catalog` exposes initial-purchase totals; `GET /storage-plans` exposes renewal charges of 10,000 VND per month, and Lifetime upgrades are unavailable because no upgrade price is defined. `checkout_enabled` is false in Production unless the complete dedicated Production TEST gate validates; that gate also requires an allowlisted email and database readiness. It creates only immutable test orders and returns no bank QR or transferable details; pending orders include simulation steps, exact amount and `CRP` reference for the SePay Dashboard Test-mode simulator. Preview remains disabled by default and has a separate opt-in. The server generates independent references: `order_reference` uses the `CRF` prefix and `payment.reference` uses `CRP`. Mock mode returns no bank instructions and marks the response `payment.mock_mode=true`. Local/Preview SePay Test mode requires environment-scoped settings and returns owner-scoped transfer details; it never enables Live processing. The shared browser checkout at `/checkout/?design_id=...` displays approved prices but remains unable to create an order unless the runtime explicitly authorizes checkout.

Payment integrations implement the `PaymentProvider` contract for transfer instructions, webhook signature verification, parsing, and transaction normalization. The current SePay adapter is the only implementation; introducing the interface does not enable another provider or Live mode.

For `POST /api/v1/payments/sepay/webhook`, only `application/json` bodies up to 64 KiB are accepted. HMAC uses `X-SePay-Timestamp` and `X-SePay-Signature: sha256=<hex>` over `{timestamp}.{raw_body}`; UTF-8 is decoded strictly only after signature verification. Verified but unmatched/mismatched/late events are retained with provider transaction ID, expected/actual amount, attempt count, and review reason, then acknowledged with HTTP 200 `{"success":true}` only after recording `MANUAL_REVIEW`; invalid/expired signatures are rejected. A payment becomes successful only for a matching reference, incoming transfer, configured receiving account, exact amount, unexpired pending order, and unique provider transaction ID. No browser endpoint can set a payment or order to paid.

An event left in `RECEIVED` after a processing failure is retried atomically when SePay retries the same signed webhook. `recoverPendingSePayWebhookEvents` is an internal bounded recovery service; configured scheduler recovery is constrained by runtime payment policy and, in Production TEST mode, only eligible test orders are recovered.

### Storage adapter contract

Business routes use `Storage` for private binary upload, read, deletion and private URL generation; database asset metadata remains in the selected database adapter. `R2StorageAdapter` keeps the existing private Worker-proxied R2 behavior, including legacy R2 object-key compatibility. `CloudinaryStorageAdapter` creates authenticated (`type=authenticated`) image assets using server-generated public IDs, signed requests and short-lived private download URLs. The Cloudinary API secret stays server-side. Uploads are proxied by the active Vercel Function or Worker runtime and keep the current request/response format; the API does not expose a direct signed upload URL to the browser.

Cloudinary is optional for Preview customer checkout and is independent of SePay Test-mode payment. `PREVIEW_ASSET_UPLOADS_ENABLED` defaults off, so no-media checkout can proceed without Cloudinary while upload, private-media, derivative and asset-cleanup operations remain unavailable. Enabling Preview uploads requires `PREVIEW_ASSET_UPLOADS_ENABLED=true`, `STORAGE_PROVIDER=cloudinary`, the complete isolated `CLOUDINARY_STAGING_*` tuple, and `CLOUDINARY_PRODUCTION_CLOUD_NAME` as a non-secret cloud-name comparison. Generic Production Cloudinary credentials and staging/Production cloud-name matches are rejected in Preview. Local development retains mock storage and rejects Cloudinary; R2 requires `STORAGE_PROVIDER=r2` and the `MEDIA` binding. This documents the source gate only: Cloudinary configuration and actual uploads in the deployed Preview environment are not asserted. Do not switch providers against existing asset rows without a separately planned binary migration. Upload cleanup is attempted if metadata persistence fails; failed cleanup is marked `DELETION_PENDING` for retry. Deletion likewise records pending state before deleting the binary and marks metadata `DELETED` only after successful storage deletion.

### Vercel runtime adapter

`api/v1.ts` receives the `/api/v1/:path*` Vercel rewrite, restores the original API path and query, and forwards it to `api/[...path].ts`. The latter converts Node `IncomingMessage`/`ServerResponse` to Web `Request`/`Response` and calls the same `handleApiRequest` used by the Worker. It preserves multiple session/CSRF cookies, supports GET/POST/PUT/PATCH/DELETE/OPTIONS, rejects other methods, bounds JSON to 64 KiB and binary image upload bodies to 4 MiB, and applies a 30-second request-body read timeout. Vercel Production uses `DATABASE_PROVIDER=turso`, `TURSO_DATABASE_URL`, and `TURSO_AUTH_TOKEN`; Preview requires `ENVIRONMENT=staging` and uses only `TURSO_STAGING_DATABASE_URL` and `TURSO_STAGING_AUTH_TOKEN`, without falling back to Production-style names. Preview Cloudinary is allowed only after full Preview customer-flow opt-in with dedicated staging credentials and a distinct Production cloud name; generic Production Cloudinary credentials are rejected. Preview does not instantiate in-memory mock storage; media operations fail closed without the isolated Cloudinary configuration. Local Vercel development retains mock storage and rejects Cloudinary credentials/provider selection. Production retains its generic Cloudinary credentials and existing selection behavior; it rejects staging Cloudinary configuration. After shared runtime-scope validation, `/catalog` uses the static product and payment policy without initializing database or storage; `/health/live` also does not touch providers. Other database-backed routes initialize the Turso connection on first use and reuse it per warm function instance; migrations are never run on request. `APP_ORIGIN` must match exactly for credentialed CORS and CSRF; Preview may use the deployment-specific `VERCEL_URL` when no fixed origin is configured. A Preview deployment was probed; runtime database connection, schema, and provider credentials remain unverified.

### Database adapter compatibility

The routes above call the shared `Database` interface and retain their existing request/response behavior. The same API contract runner exercises auth/session, design/revision conflict, preview, and asset ownership flows on local Wrangler D1 and local Turso/libSQL. Both the Cloudflare Worker (D1/R2) and Vercel (Turso/Cloudinary) adapters exist; local integration exercises Cloudflare with D1/R2 and Vercel with Turso/mock storage. See [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) for the value, batch, and error-mapping contract.

## 8. Publication and delivery implementation limits

The local publication handlers and `/p/{slug}` shell are described in [PUBLICATION_AND_DELIVERY.md](templates/PUBLICATION_AND_DELIVERY.md). Synthetic local tests cover publication after verified test-mode settlement, including a Vercel adapter flow with a local database. All five template pages have editor adapters in source: Our Universe uses its own API client; Love Letter, Our Memories, Say Yes, and Distance Means Nothing register adapters with `shared/customer-editor.js` for owner-scoped draft save/reload, private preview, and checkout navigation. Photo-capable templates also serialize media through the shared asset APIs. This source-level integration is not proof of a deployed customer journey; remote media, Production credentials/schema, SePay Sandbox, Live payment, and commercial customer delivery remain unverified or disabled.
