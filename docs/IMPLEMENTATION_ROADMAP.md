# Crushify Implementation Roadmap

**Status:** migration sequence in progress. The Cloudflare Worker/D1/R2 foundation and Vercel/local adapters are tested locally. Local synthetic order/SePay and paid-order-gated publication prototypes are covered by tests; source also contains an explicitly gated Vercel Preview customer flow. The approved standard prices exist in source, but no Production billing configuration, SePay account, live transaction, publication deployment, Vercel deployment, remote database migration, Cloudinary account test, or data transfer has been verified. Production capability is not configured.

## 1. Priority before launch

1. Resolve remaining policy/business decisions: market/legal entity, refunds/cancellation, privacy/retention, terms, publication duration, custom-service scope and support. Standard-template pricing is approved and defined in `src/product-catalog.ts`; custom-service pricing still needs owner approval.
2. Keep the homepage's approved standard prices and template paths aligned with the catalog; continue to disclose that checkout is unavailable unless an isolated Preview flow is explicitly configured.
3. Keep the existing Cloudflare backend available for rollback; verify migration/backup plans before moving any remote data.
4. Complete the tested Turso database adapter/migrations, then implement host adapters and rehearse storage-provider cutover as separate stages before storing real customer data there.
5. Implement durable drafts/assets/recipient delivery before enabling checkout; the current local payment prototype is not a launch-ready payment flow.
6. Add custom-service workflow atop shared customer/order/payment/asset services.

## 2. Proposed sprint plan

### Sprint 0 — Product decisions and release baseline (1 week)

- Approve catalog/prices/entitlements, support/refund/retention policy, custom scope/quote definitions and launch market.
- Baseline current five templates with desktop/mobile/reduced-motion fixtures and route checks.
- Select Cloudflare account/domain, GitHub repository permissions, email and candidate payment provider; validate provider account eligibility.
- Deliver: signed-off product decisions, risk register, fixture inventory, environments plan.

### Sprint 1 — Platform foundation (1–2 weeks)

- Add TypeScript Worker/API skeleton, Wrangler config, environment bindings, CI checks and reviewed staging deploy.
- Configure separate staging/production D1 and private/public R2 buckets; secrets and Access admin gate.
- Implement structured errors/request IDs, safe logging, health checks, rate-limit strategy and initial schema migrations.
- Deliver: staging-only Worker/static homepage, migration/rollback procedure, automated smoke test.

**Progress:** the repository now has a TypeScript Worker skeleton, local Wrangler/D1 configuration, initial numbered schema migration, liveness/readiness routes and unit checks. Staging/production resources, secrets, Cloudflare Access, CI and remote smoke deployment are not configured; Sprint 1 is in progress, not complete.

**Database migration progress:** D1-specific code is now behind a small database interface; the Cloudflare D1 adapter preserves the existing runtime, while the Turso/libSQL adapter and checksum-checked migration runner reuse the immutable SQLite migrations. Local libSQL tests cover repeat application, checksum drift, foreign keys and rejection of an untracked existing schema. No remote resource has been contacted or changed.

### Sprint 2 — Identity and durable drafts (1–2 weeks)

- All five template pages now have customer-editor adapters for owner-scoped draft CRUD, schema validation, and optimistic revision handling; the other four use the shared editor module and Our Universe retains its own adapter.
- Still needed: production email service, account lifecycle/privacy, and deployment-level verification of the full five-template journeys.
- Implement restore/save status and account deletion request foundations.
- All five template editor adapters are present in source. Production real-money checkout remains disabled; a separately gated, allowlisted synthetic test-order path exists only for controlled verification. See Sprint 5 for payment and deployment/provider gates.

### Sprint 3 — Assets and private preview (1–2 weeks)

- Private upload authorization/finalization, PNG/JPEG checks, private storage access/deletion, and expiring preview tokens are implemented. The five editor adapters use the shared APIs where their templates support media.
- A provider-neutral storage contract and R2/Cloudinary adapters are implemented. The current Worker defaults explicitly to R2; Cloudinary is signed/authenticated with server-side credentials and mocked in tests only.
- Vercel API adapter reuses the same router and database/storage interfaces, caps uploads at 4 MiB, and uses local Turso/mock storage for tests; Vercel Hobby is not intended for commercial processing.
- Phase 4 responsive fixes are browser-checked locally: the homepage ambient orb no longer expands document width, and Distance Means Nothing selects its visible canvas preview on mobile. Homepage and all five template routes were checked at 1366×768, 1440×900, 390×844, and 375×812; WebGL fallback visibility was separately forced and checked. Vercel CLI is authenticated but the repository is not linked to a project, so a Vercel local CLI session/Preview was not run.
- Still needed: real Vercel deployment validation, real Turso/Cloudinary account compatibility checks, a deliberate asset migration procedure before provider cutover, production buckets/accounts, image normalization and scanning policy, quotas/cleanup operations, security review, renderer version pinning, and production device/browser QA.

### Sprint 4 — Publication and template rollout (1–2 weeks)

- **Implemented locally:** migration 0005, five schema-v1 validators/renderers, immutable publication snapshots, random hashed slugs, consent-based media derivatives, publish/unpublish/republish/revoke, public recipient hydration, design-deletion cleanup, and a customer websites dashboard.
- **Verified locally:** paid-order eligibility is rechecked against order/payment/webhook evidence; integration tests cover cross-owner rejection, lifecycle revisions, consent withdrawal, public-media access and revoke. No remote database or publication deployment was used.
- **Still required:** run real staging delivery with isolated infrastructure, add expiry/cleanup operations and support procedures, and complete device/browser/reduced-motion QA across all five templates.
- **Delivery:** local/test publication flow only; no real checkout, production fulfillment, or staging acceptance.

### Sprint 5 — Checkout/payment (1–2 weeks plus provider onboarding)

- **Local prototype complete:** server-priced order snapshots, idempotency, 15-minute expiry, responsive checkout status page, HMAC-SHA256 SePay webhook verification, duplicate handling, mismatch/manual-review states, and a bounded internal recovery service for persisted webhook events. The approved standard catalog is source-defined; Preview checkout is opt-in and requires isolated Test-mode configuration. Production real-money checkout remains disabled; the dedicated Production test path is allowlisted and test-order-only.
- **Still required:** provider-account Test mode run, production candidate adapter/hosting approval, approved real catalog/pricing and terms, rate limits, a scheduled/operator recovery runner, provider reconciliation and admin review UI, monitoring, refunds, production entitlement/fulfillment integration, and independent security review.
- Do not enable a purchase CTA or live payment. A SePay Test mode integration needs a provider account and isolated bank/webhook settings; no real banking/payment credentials have been supplied.

### Sprint 6 — Custom design workflow (1–2 weeks)

- Inquiry/brief, admin queue, immutable quote versions, acceptance, deposit/balance orders, revision counters, preview/approval, delivery and project event timeline.
- Role-gated admin UX or restricted admin APIs; begin with manual human review.
- Test transition guards and deposit/balance accounting.

### Sprint 7 — Commercial hardening and launch (1–2 weeks)

- Load/cost tests, D1 query/index review, restore and deletion drills, accessibility, mobile physical device coverage, browser compatibility, provider payout/reconciliation test.
- Security review/penetration test proportionate to risk, incident/support runbook, privacy/legal review, staged rollout/rollback.
- Enable public purchase CTA only after launch checklist owner signoff.

## 3. Work estimates and dependencies

Foundational code through a staging self-service flow is roughly 6–10 engineering weeks; production launch plus custom workflow roughly 9–15 engineering weeks for one engineer, excluding waiting on provider accounts, legal work, copy/design, and external review. A team can parallelize frontend adapters, but schema/payment/publication decisions are dependencies, not safe parallel guesses.

## 4. Definition of done per module

- Unit and integration tests for validation, owner authorization and state transitions.
- Browser test for desktop/mobile and at least one reduced-motion path for all five renderers.
- Database migration is forward-only, checksummed and has recovery instructions; validate foreign keys and restore from backup before any remote migration.
- No secret in source or build artifacts; staging/production resources are distinct.
- Logs/alerts, documented support behavior, cost metric and rollback plan exist.
- No payment or publish state depends on client-provided success.

## 5. Rollout/rollback

- Use staging with synthetic data; production rollout behind server-side feature flags by template/market.
- Deploy backward-compatible schema expansion before new code; deploy readers/writers; backfill; contract only in a later migration.
- Keep previous Worker and renderer bundles available for rollback. Do not roll back by deleting D1/R2 objects.
- Disable checkout or publication independently if incidents arise; maintain customer support and payment reconciliation.

## 6. Current commercial readiness verdict

Current project has a **static catalog, five server-backed editor adapters, and local/test backend flows**. All five templates have source-level draft/editor integration; publication and payment use isolated runtime gates. The approved standard pricing policy is defined in source, not seeded into the `template_prices` fixture table. Local synthetic tests do not establish deployment or provider readiness. Production real-money checkout/settlement remain disabled; the dedicated test mode is restricted to allowlisted synthetic test orders. Custom-project intake/quotes, admin review tooling, refunds, customer-facing legal/support policies, and production entitlement/fulfillment are not ready. Do not accept real orders until the relevant owner, deployment, and provider gates pass.

## 7. Cost and quota monitoring

Indicative Cloudflare list-price snapshot checked 2026-11-04; prices/limits can change and account/region/tax conditions apply:

- Workers Paid has a **$5 USD/month minimum account charge**; Standard includes 10 million dynamic requests/month and 30 million CPU milliseconds, then listed overage rates apply. Static asset requests are listed as free/unlimited when served as assets; Worker invocations/caching behavior differ. Keep API routes separate from static assets.
- D1 on Workers Paid lists the first 25 billion rows read/month, 50 million rows written/month and 5 GB storage included, with overage pricing beyond those amounts. Unindexed scans increase rows-read billing; check query metrics.
- R2 Standard lists 10 GB-month, 1 million Class A ops and 10 million Class B ops/month free, then $0.015/GB-month, $4.50/million Class A and $0.36/million Class B; internet egress is listed free. Cloudinary currently advertises 25 monthly Free-plan credits shared across managed storage, bandwidth and transformations; verify current credit conversions, authenticated delivery feature availability, plan terms and commercial eligibility before adoption.
- Dynamic billing only is not the whole launch budget: domain, transactional email, payment provider processing/settlement/refunds, accounting/tax, support, monitoring and any image scanning/service costs are separate.
- Budget monitoring must alert on Worker invocations/CPU, D1 reads/writes/storage, R2 stored bytes/operations or Cloudinary credits, email volume, payment fees and abnormal upload traffic. Keep per-account/customer quotas to bound abuse.

Official references (verify before procurement): [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Cloudinary pricing](https://cloudinary.com/pricing), [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Pricing snapshot is indicative, not a quote or total monthly forecast.

## 8. Database abstraction phase 1B

Business services now depend on the provider-neutral database interface; D1 types remain at the Cloudflare Worker boundary and in the D1 adapter. Local test evidence covers the shared API flows on D1 and Turso/libSQL plus Turso adapter constraints, atomic rollback, result metadata, and parameter handling. The Worker still runs on D1; Turso is not connected to a Vercel/Netlify runtime.

**Still required before any data migration or host cutover:** implement and review a data importer, rehearse encrypted backup/restore, validate a non-production target with real export/import, add the target host's HTTP adapter, and perform separately authorized remote checks. No remote database has been connected, and no data has been migrated. See [HOSTING_MIGRATION.md](HOSTING_MIGRATION.md) for the gated runbook.
