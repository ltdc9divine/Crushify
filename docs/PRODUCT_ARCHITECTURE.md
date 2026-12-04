# Crushify Product & System Architecture

**Status:** architecture migration in progress. Cloudflare Worker/D1/R2 remains available as a compatibility runtime. A Vercel Node Functions adapter reuses the shared API router and Turso adapter; Cloudinary is optional for the customer flow and separately gated in Preview and for enabled uploads. Local synthetic flows and a gated Production TEST-only order/webhook/fulfillment/publication path are implemented; only immutable, allowlisted test orders are eligible. Production database/schema/ledger, credentials, SePay Sandbox, and deployment remain unverified. Live payment and real customer fulfillment are not enabled.
**Audit basis:** repository contents and local browser checks on 2026-11-05.
**Decision boundary:** SePay is only wired for local `mock`/Test mode behavior. This design does not set production prices or claim legal/compliance approval.

## 1. Product scope

Crushify offers two products over one commerce core:

1. **Self-service template:** template → editor → preview → checkout → verified payment → publish.
2. **Custom Design Service:** inquiry/brief → human review and quote → deposit → development → preview/revisions → approval → balance payment → delivery.

Both use the same customer identity, design/assets, order/payment ledger, and publication service. Custom work adds project/quote/revision records; it is not a second payment system.

## 2. Audited starting point

The repository has five standalone templates and a Cloudflare Worker/D1/R2 compatibility runtime. A provider-neutral database contract, D1 adapter, Turso/libSQL adapter and checksum-verified transactional migration CLI share the existing SQLite migrations. The Vercel catch-all Node Function reuses the HTTP router and is integration-tested with a local Turso file and mock storage; no Vercel deployment or remote Turso database has been connected. Vercel Cron is the sole configured publication lifecycle scheduler; its daily schedule and Production-only authenticated route are code-tested but no deployment or invocation is verified. Cloudflare `scheduled()` maintenance code remains for compatibility, with both Wrangler cron triggers disabled. R2/Cloudinary adapters exist, but Cloudinary is tested only with mocked HTTP. The approved standard catalog and prices are available in source and the public catalog API. Local synthetic orders, SePay HMAC webhook verification, five-template schema/recipient adapters and paid-order-gated publication are implemented; Production TEST can process only allowlisted test orders when its dedicated gate and database configuration validate. Remote migration state, provider setup, deployment, Live payments, and real customer fulfillment remain unavailable or unverified.

The homepage shows the approved standard policy: 59,000 VND including the first hosting month, 10,000 VND per additional month, and 199,000 VND for Lifetime. Card and customization links navigate to their standalone templates; each card also offers a preview dialog whose primary action opens the real template. The homepage does not create an order or start checkout. Production checkout remains disabled by default and can enable only the allowlisted TEST-only path; Preview checkout requires its separate isolated gate. The previous integration findings are recorded in [PRODUCT-INTEGRATION-AUDIT.md](../PRODUCT-INTEGRATION-AUDIT.md).

## 3. Target topology

```text
Browser (current HTML/CSS/JavaScript + template-specific renderers)
   ├── static GET ───────────────> Vercel Development / Netlify candidate
   └── /api/v1/* ────────────────> shared application services
                                      ├── database adapter ──> Turso/libSQL
                                      ├── storage adapter ───> R2 or gated Cloudinary
                                      ├── payment adapter ────> SePay
                                      └── email adapter

SePay Test mode webhook ─ signed event ─> explicitly gated local/Preview API route
Admin (magic-link session + exact-email allowlist) ───────> current application admin API
MFA, external identity provider and application roles ───────────────> future hardening

Rollback path: Cloudflare Worker ──> D1 + R2
```

The Vercel HTTP adapter and Turso runtime wiring are implemented locally; Cloudinary and the Preview upload gate are separately opt-in and require staging credentials. The Cloudflare Worker/D1/R2 adapter remains available. SePay Live, Netlify, production payment configuration and deployment remain unimplemented. Do not point new code at customer data until an explicit, verified database and binary data migration plan exists.

### Runtime boundaries

- Keep the present frontend and each template's own CSS, JavaScript, and 3D experience. Add only small shared browser modules/adapters when a template opts in.
- Use Cloudflare Workers Static Assets or Vercel static hosting for the homepage, template source files, and versioned assets. Static assets are not a per-customer HTML publishing database.
- Route `/api/v1/*`, authenticated previews, local-only payment webhooks, and the current `/p/{slug}` publication shell through the selected server-side API adapter. Keep public static routes cacheable independently of API responses. The publication shell and lifecycle have only been verified locally.
- Use the database contract for metadata and state transitions only. Turso/libSQL uses the existing SQLite migrations; never put image bytes/base64 in the database.
- Keep original and draft media private in the selected storage adapter. In Preview, Cloudinary uploads are enabled only when `PREVIEW_ASSET_UPLOADS_ENABLED=true`, the customer-flow gate is complete and dedicated staging Cloudinary configuration validates; unset or false uploads keep no-media checkout independent of Cloudinary.
- A published gift uses the supported public route `/p/{slug}`. The public renderer resolves a published design version and its pinned template version from the publication API. Do not expose a draft or an enumerable D1 ID.

### Environments

Keep local, Vercel development, and any later Netlify production-candidate resources, credentials, webhook endpoints, and payment-provider modes separate. Netlify eligibility and terms must be verified before commercial use. Never point local/staging deployments at production customer data or storage. Production deployment requires a reviewed, explicit release process.

## 4. Request/data flows

### Self-service

1. Browser obtains public catalog/template metadata and creates an anonymous or email-verified customer session.
2. Browser loads template defaults and edits local data. Draft operations send versioned JSON to the selected API runtime; the server validates against that template's registered schema.
3. Images upload through short-lived upload sessions; the selected server adapter validates authorization, limits, object key, checksum and finalization before using private storage.
4. Preview uses the same pinned recipient renderer and a short-lived preview capability, but reads a draft only after authorization. Preview URLs are not gift URLs.
5. Checkout is created server-side from an enabled catalog price and the current design version. Browser-submitted amounts are ignored.
6. Payment confirmation comes only from a verified provider webhook or a documented, audited admin reconciliation. The success/return page is informational.
7. Once paid, the API runtime atomically finalizes the order, pins immutable design/template versions, assigns a random slug and queues/records publishing. Publish is idempotent and can be retried.

### Custom Design

1. Customer submits a brief and references/uploads assets; status is `BRIEF_SUBMITTED`.
2. Admin reviews scope, risks, deliverables, revision allowance, dates, and price; issues a versioned quote with expiry.
3. Customer accepts the quote; a deposit order/payment is created. Verified deposit changes project to `DEPOSIT_PAID`.
4. Admin records start, preview-ready, revision requests and approvals as explicit transitions with actor/time and revision count.
5. Approval creates or confirms the balance-due order. Verified balance payment enables delivery.
6. Delivery attaches final artifacts/publication reference and moves project to `DELIVERED`.

## 5. Design principles

- Server is authoritative for customer ownership, allowed template/version, quote/order amounts, payment states, access, and publication.
- Data contracts are template-specific and schema-versioned. Never infer a new schema from arbitrary client JSON.
- Published content is immutable/version-pinned; edits create a new draft/revision and republish after entitlement checks.
- Explicit state transitions with audit records; reject invalid transitions instead of silently coercing statuses.
- Keep user-provided copy as text, validate shape/length, and render with safe DOM/text APIs. Never interpolate untrusted content as HTML or script.
- Measure paid Worker requests/CPU, D1 row metrics, R2 storage/operations, image processing, payment fees, email and support costs. See [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md).

## 6. Production gates before launch

- Confirm legal entity, terms, privacy/retention policy, refund/cancellation rules, tax/accounting obligations, provider eligibility and data-location expectations for target markets.
- The standard-template price policy is approved in source; confirm any discounts, custom-design scope and service-level expectations separately.
- Select payment and email providers only after account, settlement currency, refund, webhook, fee, and compliance checks.
- Add automated tests, backup/restore drills, monitoring/alerts, rate limits, incident/rollback procedure, accessibility and real-device testing.
- Pin or locally bundle CDN dependencies and document licenses. Test CSP/integrity against the existing inline-script templates before tightening policy.
