import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";

const TEST_AMOUNT_VND = 50_000;
const TEST_STORAGE_AMOUNT_VND = 1_000;
const TEST_TOTAL_VND = TEST_AMOUNT_VND + TEST_STORAGE_AMOUNT_VND;

function signedHeaders(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const bodyBytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const signature = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), bodyBytes]))
    .digest("hex");
  return {
    "Content-Type": "application/json",
    "X-SePay-Timestamp": String(timestamp),
    "X-SePay-Signature": `sha256=${signature}`,
  };
}

export async function runPaymentContract({
  request,
  seedPrice,
  owner,
  ownerEmail,
  designId,
  webhookSecret,
  receivingAccount,
  otherOwner,
  expireOrder,
  cancelOrder,
  failSettlementStep,
  restoreSettlementStep,
  inspectWebhookOutcomes,
  inspectWebhookEvent,
  inspectSettlementEvidence,
  inspectSettlementEvidenceOwner,
  inspectEvidenceSources,
  inspectSettlementState,
  insertApiObservation,
  seedRecoveryOrder,
  setManualReviewFlags,
  insertPendingFulfillmentJob,
  callFulfillmentForOrder,
  recoverFulfillments,
  setPublicationExpiry,
  setPublicationEntitlementStatus,
  countOrdersForDesign,
  deactivateTemplatePrice,
  inspectEntitlement,
  inspectStoragePlan,
  inspectOrderArtifacts,
  inspectOrderPricingSnapshot,
  tamperOrderPricingSnapshot,
  restoreOrderPricingSnapshot,
  setPaymentCurrency,
  restorePaymentCurrency,
  setLegacyRenewalRequestHash,
  failPublicationCreation,
  restorePublicationCreation,
  inspectFulfillmentJob,
  makeFulfillmentJobDue,
  setFulfillmentJobLease,
  setFulfillmentJobAttempts,
  runConcurrentFulfillmentClaims,
  assertRecoveryIgnoresOrder,
  failPublicationPublishing,
  restorePublicationPublishing,
  inspectPublicationIdentity,
  allTemplates = false,
  testStandardPricing = false,
  resetDesignCreateRateLimit,
  expectedMode = "sepay-test",
  label,
}) {
  const idempotencyKey = `payment-test-${randomUUID()}`;
  if (testStandardPricing) {
    const catalog = await request("/catalog", null);
    assert.equal(catalog.response.status, 200, `${label}: public catalog is available`);
    assert.equal(catalog.body.pricing_policy.catalog_enabled, true);
    assert.equal(catalog.body.checkout_enabled, true,
      `${label}: local integration profile explicitly enables test checkout`);
    assert.deepEqual(catalog.body.products.map((product) => product.id).sort(), [
      "distance-means-nothing",
      "love-letter",
      "our-memories",
      "our-universe",
      "say-yes",
    ]);
    assert.ok(catalog.body.products.every((product) => product.available));
    const storageCatalog = await request("/storage-plans", owner);
    assert.equal(storageCatalog.response.status, 200);
    assert.equal(storageCatalog.body.renewal_month_price_minor, 10_000);
    assert.deepEqual(catalog.body.storage_durations.map((plan) => plan.amount_minor), [
      59_000, 79_000, 109_000, 169_000, 199_000,
    ]);
  }
  const createRequest = (key = idempotencyKey, id = designId, extra = {}) => request(
    "/orders",
    owner,
    {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        design_id: id,
        storage_plan_id: "1-month",
        asset_consents: [],
        ...extra,
      }),
    },
  );
  const assertSingleOrderPayment = async (orderId, message) => {
    if (!inspectOrderArtifacts) return;
    const artifacts = await inspectOrderArtifacts(orderId);
    assert.equal(artifacts.payments, 1, `${label}: ${message}`);
  };
  const unpriced = await createRequest(`unpriced-${randomUUID()}`);
  assert.equal(unpriced.response.status, 422, `${label}: empty catalog cannot create an order`);
  assert.equal(unpriced.body.error.code, "PRICE_UNAVAILABLE");
  await seedPrice(TEST_AMOUNT_VND);

  const unauthorized = await request("/orders", null, {
    method: "POST",
    json: { design_id: designId, storage_plan_id: "1-month", asset_consents: [] },
  });
  assert.equal(unauthorized.response.status, 401, `${label}: order requires authentication`);

  for (const [invalidDesignId, status] of [
    [undefined, 400],
    ["not-a-uuid", 400],
    ["00000000-0000-4000-8000-000000000099", 404],
  ]) {
    const body = {
      storage_plan_id: "1-month",
      asset_consents: [],
      ...(invalidDesignId === undefined ? {} : { design_id: invalidDesignId }),
    };
    const invalidDesign = await request("/orders", owner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `invalid-design-${randomUUID()}`,
      },
      body: JSON.stringify(body),
    });
    assert.equal(invalidDesign.response.status, status,
      `${label}: reject ${invalidDesignId ?? "missing"} design ID`);
  }

  const unsupportedDuration = await request("/orders", owner, {
    method: "POST",
    mutating: true,
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": `unsupported-duration-${randomUUID()}`,
    },
    body: JSON.stringify({
      design_id: designId,
      duration_type: "weekly",
      hosting_months: 1,
      asset_consents: [],
    }),
  });
  assert.equal(unsupportedDuration.response.status, 400,
    `${label}: reject unsupported duration type`);

  const tampered = await createRequest(`tampered-${randomUUID()}`, designId, {
    amount: 1,
    total_minor: 1,
    currency: "USD",
  });
  assert.equal(tampered.response.status, 400, `${label}: client cannot set amount`);
  const forgedPayment = await createRequest(`forged-payment-${randomUUID()}`, designId, {
    paid: true,
    status: "PAID",
    payment_verified: true,
    amount_paid: TEST_TOTAL_VND,
    provider: "MOCK",
    payment_provider: "SEPAY",
  });
  assert.equal(forgedPayment.response.status, 400,
    `${label}: customer-supplied payment claims are rejected`);

  const ordersBeforeCreate = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const created = await createRequest();
  assert.equal(created.response.status, 201, `${label}: create test order`);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeCreate + 1,
      `${label}: initial request creates exactly one order`);
  }
  await assertSingleOrderPayment(created.body.order_id, "new order creates exactly one payment");
  assert.equal(created.body.total_minor, TEST_TOTAL_VND, `${label}: server-side price snapshot`);
  if (inspectOrderPricingSnapshot) {
    await inspectOrderPricingSnapshot(created.body.order_id);
  }
  assert.equal(created.body.currency, "VND");
  assert.equal(created.body.status, "AWAITING_PAYMENT");
  assert.equal(created.body.payment.status, "PENDING");
  assert.equal(created.body.payment.provider, "SEPAY");
  const lostResponseKey = `lost-response-${randomUUID()}`;
  const lostResponseOrdersBefore = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const lostResponseCreate = await createRequest(lostResponseKey);
  assert.equal(lostResponseCreate.response.status, 201,
    `${label}: lost-response checkout commits an order`);
  const serverOrderList = await request("/orders", owner);
  assert.equal(serverOrderList.response.status, 200,
    `${label}: authenticated customer can list recovery orders`);
  const recovered = serverOrderList.body.orders.find((order) =>
    order.order_id === lostResponseCreate.body.order_id);
  assert.ok(recovered,
    `${label}: server order list returns the original committed order`);
  assert.equal(recovered.status, "AWAITING_PAYMENT");
  const lostResponseReplay = await createRequest(lostResponseKey);
  assert.equal(lostResponseReplay.response.status, 200,
    `${label}: replay after local state loss reuses the original order`);
  assert.equal(lostResponseReplay.body.order_id, lostResponseCreate.body.order_id);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), lostResponseOrdersBefore + 1,
      `${label}: lost-response recovery does not create a duplicate order`);
  }
  await assertSingleOrderPayment(lostResponseCreate.body.order_id,
    "lost-response recovery creates no duplicate payment");
  const previewCapability = await request(`/designs/${designId}/preview`, owner, {
    method: "POST",
    mutating: true,
  });
  assert.equal(previewCapability.response.status, 201,
    `${label}: create shareable preview capability for order isolation checks`);
  const previewOrderStatus = await request(`/orders/${created.body.order_id}/status`, null, {
    token: previewCapability.body.token,
  });
  assert.equal(previewOrderStatus.response.status, 401,
    `${label}: preview capability cannot read order/payment status`);
  const previewOrderDetails = await request(`/orders/${created.body.order_id}`, null, {
    token: previewCapability.body.token,
  });
  assert.equal(previewOrderDetails.response.status, 401,
    `${label}: preview capability cannot read order/payment details`);
  if (otherOwner) {
    const sharedPreviewOrder = await request(`/orders/${created.body.order_id}/status`, otherOwner, {
      token: previewCapability.body.token,
    });
    assert.equal(sharedPreviewOrder.response.status, 404,
      `${label}: sharing a preview does not grant another customer access to its order`);
  }
  assert.deepEqual(created.body.storage_plan, {
    id: "1-month",
    title: "1 tháng",
    duration_months: 1,
    lifetime: false,
  });
  if (expectedMode === "mock") {
    assert.equal(created.body.payment.qr_url, null, `${label}: mock mode never presents a bank QR`);
    assert.equal(created.body.payment.instructions, null, `${label}: mock mode has no bank instructions`);
    assert.equal(created.body.payment.mock_mode, true);
  } else {
    assert.equal(created.body.payment.mock_mode, false);
    assert.ok(created.body.payment.qr_url, `${label}: Test mode instructions include a QR`);
    assert.deepEqual(created.body.payment.instructions, {
      bank_code: "MB",
      bank_account: receivingAccount,
      account_name: "Crushify Test",
      amount_minor: TEST_TOTAL_VND,
      reference: created.body.payment.reference,
      qr_url: created.body.payment.qr_url,
    });
  }
  assert.match(created.body.order_reference, /^CRF[A-F0-9]{16}$/);
  assert.match(created.body.payment.reference, /^CRP[A-F0-9]{16}$/);
  assert.notEqual(created.body.order_reference, created.body.payment.reference,
    `${label}: order and payment references are independent`);

  if (testStandardPricing) {
    const termCases = [
      [1, 59_000],
      [2, 69_000],
      [3, 79_000],
      [4, 89_000],
      [5, 99_000],
      [6, 109_000],
      [7, 119_000],
      [12, 169_000],
      [24, 289_000],
    ];
    for (const [months, total] of termCases) {
      const result = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `policy-${months}-${randomUUID()}`,
        },
        body: JSON.stringify({
          design_id: designId,
          duration_type: "monthly",
          hosting_months: months,
          asset_consents: [],
        }),
      });
      assert.equal(result.response.status, 201, `${label}: create ${months}-month policy order`);
      assert.equal(result.body.total_minor, total, `${label}: calculate ${months}-month policy price`);
      assert.equal(result.body.pricing_snapshot.total_minor, total);
      assert.equal(result.body.pricing_snapshot.hosting_months, months);
      assert.equal(result.body.pricing_snapshot.currency, "VND");
      assert.equal(result.body.pricing_snapshot.pricing_version, "standard-v1");
      const expectedPlanId = [1, 3, 6, 12].includes(months)
        ? months === 1 ? "1-month" : `${months}-months`
        : `custom-${months}-months`;
      assert.equal(result.body.storage_plan.id, expectedPlanId);
      assert.equal(result.body.storage_plan.duration_months, months);
      assert.equal(result.body.storage_plan.lifetime, false);
      const reloaded = await request(`/orders/${result.body.order_id}/status`, owner);
      assert.deepEqual(reloaded.body.pricing_snapshot, result.body.pricing_snapshot,
        `${label}: persisted pricing snapshot is returned unchanged`);
      assert.deepEqual(reloaded.body.storage_plan, result.body.storage_plan,
        `${label}: persisted storage duration is returned unchanged`);
      if (inspectStoragePlan) {
        const storedPlan = await inspectStoragePlan(expectedPlanId);
        assert.equal(storedPlan.duration_months, months,
          `${label}: exact requested duration is persisted in the storage plan`);
        assert.equal(storedPlan.is_lifetime, 0);
        assert.equal(storedPlan.status, "ACTIVE");
      }
    }

    const lifetime = await request("/orders", owner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `policy-lifetime-${randomUUID()}`,
      },
      body: JSON.stringify({
        design_id: designId,
        duration_type: "lifetime",
        hosting_months: null,
        asset_consents: [],
      }),
    });
    assert.equal(lifetime.response.status, 201, `${label}: create lifetime policy order`);
    assert.equal(lifetime.body.total_minor, 199_000, `${label}: lifetime is a single 199000 VND package`);
    assert.equal(lifetime.body.pricing_snapshot.duration_type, "lifetime");
    assert.equal(lifetime.body.pricing_snapshot.lifetime_price_minor, 199_000);
    assert.equal(lifetime.body.pricing_snapshot.hosting_months, null);
    assert.deepEqual(lifetime.body.storage_plan, {
      id: "lifetime",
      title: "Trọn đời",
      duration_months: null,
      lifetime: true,
    });

    for (const hostingMonths of [-1, 0, 1.5, null, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `invalid-months-${randomUUID()}`,
        },
        body: JSON.stringify({
          design_id: designId,
          duration_type: "monthly",
          hosting_months: hostingMonths,
        }),
      });
      assert.equal(invalid.response.status, 400, `${label}: reject invalid month count ${hostingMonths}`);
    }
    const unsupportedCalendarRange = await request("/orders", owner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `invalid-calendar-range-${randomUUID()}`,
      },
      body: JSON.stringify({
        design_id: designId,
        duration_type: "monthly",
        hosting_months: 1_000_000_000,
      }),
    });
    assert.equal(unsupportedCalendarRange.response.status, 422,
      `${label}: reject durations that cannot produce a representable expiry`);

    const unsupportedPlan = await createRequest(
      `unsupported-plan-${randomUUID()}`,
      designId,
      { storage_plan_id: "2-months" },
    );
    assert.equal(unsupportedPlan.response.status, 400, `${label}: reject unsupported hosting plan`);

    const modifiedPrice = await request("/orders", owner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `modified-total-${randomUUID()}`,
      },
      body: JSON.stringify({
        design_id: designId,
        duration_type: "monthly",
        hosting_months: 3,
        total_minor: 1,
      }),
    });
    assert.equal(modifiedPrice.response.status, 400, `${label}: client cannot supply a total`);
  }

  const concurrentKey = `concurrent-${randomUUID()}`;
  const ordersBeforeConcurrent = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const concurrentOrders = await Promise.all([
    createRequest(concurrentKey),
    createRequest(concurrentKey),
  ]);
  assert.ok(concurrentOrders.every((item) => item.response.status === 200 || item.response.status === 201),
    `${label}: concurrent order retries succeed idempotently`);
  assert.equal(concurrentOrders[0].body.order_id, concurrentOrders[1].body.order_id);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeConcurrent + 1,
      `${label}: concurrent retries create one order`);
  }
  await assertSingleOrderPayment(concurrentOrders[0].body.order_id,
    "concurrent same-key retries create one payment");

  const otherDesign = await request("/designs", owner, {
    method: "POST",
    mutating: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ template_id: "our-universe", schema_version: 1 }),
  });
  assert.equal(otherDesign.response.status, 201);
  const ordersBeforeConflict = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const conflictingKey = await createRequest(idempotencyKey, otherDesign.body.design_id);
  assert.equal(conflictingKey.response.status, 409, `${label}: idempotency key binds request payload`);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeConflict,
      `${label}: same key with a different payload creates no order`);
  }

  const anonymousStatus = await request(`/orders/${created.body.order_id}/status`);
  assert.equal(anonymousStatus.response.status, 401, `${label}: order status requires authentication`);
  const invalidOrderId = await request("/orders/not-a-uuid/status", owner);
  assert.equal(invalidOrderId.response.status, 404, `${label}: invalid order identifiers are not resolved`);
  if (otherOwner) {
    const crossOwnerStatus = await request(`/orders/${created.body.order_id}/status`, otherOwner);
    assert.equal(crossOwnerStatus.response.status, 404, `${label}: another customer cannot read order details`);
    const crossOwnerCreate = await request("/orders", otherOwner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `cross-owner-${randomUUID()}`,
      },
      body: JSON.stringify({
        design_id: designId,
        storage_plan_id: "1-month",
        asset_consents: [],
      }),
    });
    assert.equal(crossOwnerCreate.response.status, 404, `${label}: another customer cannot order an owned draft`);
  }

  const invalidBody = JSON.stringify({ id: 880001, accountNumber: receivingAccount, code: created.body.payment.reference,
    transferType: "in", transferAmount: created.body.total_minor });
  const invalidSignature = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-SePay-Timestamp": String(Math.floor(Date.now() / 1000)),
      "X-SePay-Signature": `sha256=${"0".repeat(64)}`,
    },
    body: invalidBody,
  });
  assert.equal(invalidSignature.response.status, 401, `${label}: reject invalid signature`);
  const unchangedAfterInvalidSignature = await request(`/orders/${created.body.order_id}/status`, owner);
  assert.equal(unchangedAfterInvalidSignature.body.status, "AWAITING_PAYMENT",
    `${label}: invalid signatures do not mutate the order`);
  assert.equal(unchangedAfterInvalidSignature.body.payment.status, "PENDING");
  if (inspectOrderArtifacts) {
    assert.deepEqual(await inspectOrderArtifacts(created.body.order_id), {
      payments: 1,
      processedEvents: 0,
      publications: 0,
      entitlements: 0,
      fulfillmentJobs: 0,
    }, `${label}: invalid signatures do not persist settlement or fulfillment state`);
  }
  const missingSignature = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: invalidBody,
  });
  assert.equal(missingSignature.response.status, 401, `${label}: reject missing signature`);
  const futureHeaders = signedHeaders(webhookSecret, invalidBody, Math.floor(Date.now() / 1000) + 302);
  const future = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: futureHeaders,
    body: invalidBody,
  });
  assert.equal(future.response.status, 401, `${label}: reject future timestamp`);
  const wrongContentType = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: { ...signedHeaders(webhookSecret, invalidBody), "Content-Type": "text/plain" },
    body: invalidBody,
  });
  assert.equal(wrongContentType.response.status, 415, `${label}: webhook requires JSON`);
  const invalidUtf8Body = Buffer.from([0xc3, 0x28]);
  const invalidUtf8 = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, invalidUtf8Body),
    body: invalidUtf8Body,
  });
  assert.equal(invalidUtf8.response.status, 400, `${label}: reject invalid UTF-8 after signature verification`);

  const staleHeaders = signedHeaders(webhookSecret, invalidBody, Math.floor(Date.now() / 1000) - 301);
  const stale = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: staleHeaders,
    body: invalidBody,
  });
  assert.equal(stale.response.status, 401, `${label}: reject expired timestamp`);

  const validPayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 1,
    accountNumber: receivingAccount,
    code: created.body.payment.reference,
    transferType: "in",
    transferAmount: created.body.total_minor,
  });
  if (insertApiObservation) {
    await insertApiObservation(created.body.order_id, String(JSON.parse(validPayload).id));
  }
  const validHeaders = signedHeaders(webhookSecret, validPayload);
  const concurrentDeliveries = await Promise.all([
    request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: validHeaders,
      body: validPayload,
    }),
    request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: validHeaders,
      body: validPayload,
    }),
  ]);
  assert.deepEqual(concurrentDeliveries.map((item) => item.response.status), [200, 200],
    `${label}: concurrent duplicate webhook is acknowledged idempotently; responses=${
      JSON.stringify(concurrentDeliveries.map((item) => ({
        status: item.response.status,
        body: item.body,
      })))
    }`);
  const paid = await request(`/orders/${created.body.order_id}/status`, owner);
  assert.equal(paid.response.status, 200);
  assert.equal(paid.body.status, "FULFILLED", `${label}: verified payment and publication complete fulfillment`);
  assert.equal(paid.body.fulfillment_status, "COMPLETED");
  assert.equal(paid.body.payment.status, "SUCCEEDED");
  const ordersBeforeReplay = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const retried = await createRequest(idempotencyKey);
  assert.equal(retried.response.status, 200, `${label}: terminal idempotent retry succeeds`);
  assert.equal(retried.body.order_id, created.body.order_id);
  assert.equal(retried.body.status, "FULFILLED",
    `${label}: terminal replay preserves fulfilled status`);
  assert.equal(retried.body.payment.status, "SUCCEEDED",
    `${label}: terminal replay preserves payment state`);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeReplay,
      `${label}: terminal replay creates no order`);
  }
  await assertSingleOrderPayment(created.body.order_id,
    "terminal replay preserves the single payment");
  const replay = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: validHeaders,
    body: validPayload,
  });
  assert.equal(replay.response.status, 200, `${label}: provider retry is acknowledged`);
  const stillPaid = await request(`/orders/${created.body.order_id}/status`, owner);
  assert.equal(stillPaid.body.status, "FULFILLED", `${label}: replay does not apply the payment twice`);
  if (inspectSettlementEvidence) {
    assert.equal(await inspectSettlementEvidence(String(JSON.parse(validPayload).id)), 1,
      `${label}: duplicate deliveries persist one settlement evidence row`);
  }
  if (inspectOrderArtifacts) {
    const artifacts = await inspectOrderArtifacts(created.body.order_id);
    assert.deepEqual(artifacts, {
      payments: 1,
      processedEvents: 1,
      publications: 1,
      entitlements: 1,
      fulfillmentJobs: 1,
    }, `${label}: replay creates no duplicate settlement or fulfillment records`);
  }
  if (inspectEvidenceSources && insertApiObservation) {
    assert.deepEqual(await inspectEvidenceSources(created.body.order_id), {
      SEPAY_WEBHOOK: 1,
      SEPAY_API_V2: 0,
      API_OBSERVATIONS: 1,
    }, `${label}: API observations remain separate from webhook settlement evidence`);
  }

  if (allTemplates) {
    const templateIds = [
      "our-universe",
      "love-letter",
      "our-memories",
      "say-yes",
      "distance-means-nothing",
    ];
    const workflows = [];
    for (const [index, templateId] of templateIds.entries()) {
      if (templateId === "our-universe") continue;
      const createdDesign = await request("/designs", owner, {
        method: "POST",
        mutating: true,
        json: { template_id: templateId, schema_version: templateId === "love-letter" ? 2 : 1 },
      });
      assert.equal(createdDesign.response.status, 201,
        `${label}: create ${templateId} with its current schema version`);
      const data = structuredClone(createdDesign.body.data);
      const marker = `mock-publication-${templateId}-${randomUUID()}`;
      if (templateId === "love-letter") {
        data.from = "Synthetic Sender";
        data.to = "Synthetic Recipient";
        data.msg = marker;
      } else if (templateId === "our-memories") {
        data.sender = "Synthetic Sender";
        data.receiver = "Synthetic Recipient";
        data.story = marker;
      } else if (templateId === "say-yes") {
        data.sender = "Synthetic Sender";
        data.receiver = "Synthetic Recipient";
        data.question = marker;
      } else if (templateId === "distance-means-nothing") {
        data.sender.name = "Synthetic Sender";
        data.receiver.name = "Synthetic Recipient";
        data.message = marker;
      }
      const saved = await request(`/designs/${createdDesign.body.design_id}`, owner, {
        method: "PUT",
        mutating: true,
        json: {
          schema_version: createdDesign.body.schema_version,
          expected_revision: 1,
          data,
        },
      });
      assert.equal(saved.response.status, 200, `${label}: customize ${templateId}`);
      assert.equal(saved.body.revision, 2);
      const reloaded = await request(`/designs/${createdDesign.body.design_id}`, owner);
      assert.equal(reloaded.response.status, 200, `${label}: reload ${templateId}`);
      assert.equal(reloaded.body.revision, 2);
      const markerFrom = (value) => templateId === "love-letter" ? value.msg
        : templateId === "our-memories" ? value.story
          : templateId === "say-yes" ? value.question
            : value.message;
      assert.equal(markerFrom(reloaded.body.data), marker, `${label}: persist ${templateId} customization`);

      const staleRevision = await request(`/designs/${createdDesign.body.design_id}`, owner, {
        method: "PUT",
        mutating: true,
        json: {
          schema_version: createdDesign.body.schema_version,
          expected_revision: 1,
          data: reloaded.body.data,
        },
      });
      assert.equal(staleRevision.response.status, 409, `${label}: reject stale ${templateId} revision`);
      if (otherOwner) {
        const crossOwnerRead = await request(`/designs/${createdDesign.body.design_id}`, otherOwner);
        assert.equal(crossOwnerRead.response.status, 404, `${label}: protect ${templateId} design ownership`);
        const crossOwnerUpdate = await request(`/designs/${createdDesign.body.design_id}`, otherOwner, {
          method: "PUT",
          mutating: true,
          json: {
            schema_version: createdDesign.body.schema_version,
            expected_revision: 2,
            data: reloaded.body.data,
          },
        });
        assert.equal(crossOwnerUpdate.response.status, 404,
          `${label}: reject cross-owner ${templateId} updates`);
      }

      const preview = await request(`/designs/${createdDesign.body.design_id}/preview`, owner, {
        method: "POST",
        mutating: true,
      });
      assert.equal(preview.response.status, 201, `${label}: preview ${templateId}`);
      const previewData = await request("/previews", null, { token: preview.body.token });
      assert.equal(previewData.response.status, 200);
      assert.equal(previewData.body.template_id, templateId);
      assert.equal(markerFrom(previewData.body.data), marker, `${label}: preview saved ${templateId} data`);

      if (testStandardPricing) {
        const policyOrder = await request("/orders", owner, {
          method: "POST",
          mutating: true,
          headers: { "Idempotency-Key": `policy-${templateId}-${randomUUID()}` },
          json: {
            design_id: createdDesign.body.design_id,
            duration_type: "monthly",
            hosting_months: 3,
          },
        });
        assert.equal(policyOrder.response.status, 201,
          `${label}: central pricing accepts standard product ${templateId}`);
        assert.equal(policyOrder.body.total_minor, 79_000,
          `${label}: central 3-month total is consistent for ${templateId}`);
        assert.equal(policyOrder.body.pricing_snapshot.template_id, templateId);
      }

      const order = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `phase712-${randomUUID()}` },
        json: {
          design_id: createdDesign.body.design_id,
          storage_plan_id: "1-month",
          asset_consents: [],
        },
      });
      assert.equal(order.response.status, 201, `${label}: create ${templateId} order`);
      assert.equal(order.body.total_minor, TEST_TOTAL_VND);
      assert.equal(order.body.design_revision, 2);
      const unpaidPublication = await request("/publications", owner, {
        method: "POST",
        mutating: true,
        json: {
          order_id: order.body.order_id,
          expected_revision: 2,
          asset_consents: [],
        },
      });
      assert.equal(unpaidPublication.response.status, 422,
        `${label}: unpublished ${templateId} order cannot be published`);
      assert.equal(unpaidPublication.body.error.code, "PAYMENT_NOT_VERIFIED");
      workflows.push({ templateId, marker, designId: createdDesign.body.design_id, order });
    }

    for (const [index, workflow] of workflows.entries()) {
      const transactionId = String(Date.now() * 100 + index + 100);
      const payload = JSON.stringify({
        id: transactionId,
        accountNumber: receivingAccount,
        code: workflow.order.body.payment.reference,
        transferType: "in",
        transferAmount: workflow.order.body.total_minor,
      });
      if (workflow.templateId === "distance-means-nothing" && failPublicationCreation) {
        await failPublicationCreation(workflow.order.body.order_id);
      }
      const settlement = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: signedHeaders(webhookSecret, payload),
        body: payload,
      });
      assert.equal(settlement.response.status, 200,
        `${label}: signed local settlement for ${workflow.templateId}`);
      if (workflow.templateId === "distance-means-nothing" && failPublicationCreation) {
        const deferred = await request(`/orders/${workflow.order.body.order_id}/status`, owner);
        assert.equal(deferred.body.status, "FULFILLING",
          `${label}: publication failure leaves the paid order retryable`);
        assert.equal(deferred.body.payment.status, "SUCCEEDED");
        const failed = await inspectOrderArtifacts(workflow.order.body.order_id);
        assert.deepEqual(failed, {
          payments: 1,
          processedEvents: 1,
          publications: 0,
          entitlements: 0,
          fulfillmentJobs: 1,
          failedJobs: 1,
        });
        if (inspectFulfillmentJob) {
          const job = await inspectFulfillmentJob(workflow.order.body.order_id);
          assert.equal(job.status, "FAILED");
          assert.equal(job.attempts, 1);
          assert.ok(Date.parse(job.next_attempt_at) > Date.now(),
            `${label}: failed fulfillment observes retry backoff`);
          assert.ok(job.last_failure_at);
          assert.match(job.last_error_code, /^(DATABASE_ERROR|RANGE_ERROR|TYPE_ERROR|FULFILLMENT_FAILED)$/);
          assert.equal(job.lease_token, null);
          assert.equal(job.lease_expires_at, null);
        }
        const earlyRecovery = await recoverFulfillments();
        assert.equal(earlyRecovery.attempted, 0,
          `${label}: recovery does not bypass the retry backoff`);

        if (runConcurrentFulfillmentClaims) {
          const concurrent = await runConcurrentFulfillmentClaims(workflow.order.body.order_id);
          assert.equal(concurrent.claimed, 1,
            `${label}: only one concurrent worker acquires the job`);
          assert.equal(concurrent.completed, 0,
            `${label}: the injected failure keeps the job retryable`);
          assert.equal(concurrent.competingCompleted, false,
            `${label}: the competing worker cannot finalize another worker's lease`);
          const afterRace = await inspectFulfillmentJob(workflow.order.body.order_id);
          assert.equal(afterRace.attempts, 2,
            `${label}: a losing worker does not increment the attempt count`);
          assert.equal(afterRace.status, "FAILED");
        }

        if (setFulfillmentJobLease) {
          await setFulfillmentJobLease(
            workflow.order.body.order_id,
            "synthetic-active-lease",
            "2999-01-01T00:00:00.000Z",
          );
          const activeLease = await recoverFulfillments();
          assert.equal(activeLease.attempted, 0,
            `${label}: a live lease cannot be claimed by another worker`);
          const activeJob = await inspectFulfillmentJob(workflow.order.body.order_id);
          assert.equal(activeJob.lease_token, "synthetic-active-lease");
          await setFulfillmentJobLease(
            workflow.order.body.order_id,
            "synthetic-expired-lease",
            "2000-01-01T00:00:00.000Z",
          );
        }
        await restorePublicationCreation(workflow.order.body.order_id);
        const recovered = await recoverFulfillments();
        assert.equal(recovered.completed, 1, `${label}: recovery retries failed fulfillment`);
        const recoveredJob = await inspectFulfillmentJob?.(workflow.order.body.order_id);
        if (recoveredJob) {
          assert.equal(recoveredJob.status, "COMPLETED");
          assert.equal(recoveredJob.lease_token, null);
          assert.equal(recoveredJob.lease_expires_at, null);
        }
      }

      const status = await request(`/orders/${workflow.order.body.order_id}/status`, owner);
      assert.equal(status.body.status, "FULFILLED",
        `${label}: ${workflow.templateId} fulfillment completes`);
      assert.equal(status.body.payment.status, "SUCCEEDED");
      const websites = await request("/publications", owner);
      assert.equal(websites.response.status, 200);
      const website = websites.body.websites.find((item) => item.design_id === workflow.designId);
      assert.ok(website?.publication_id, `${label}: ${workflow.templateId} has a publication`);
      assert.equal(website.template_id, workflow.templateId);
      assert.equal(website.publication_status, "PUBLISHED");
      assert.ok(website.storage_plan?.expires_at, `${label}: storage entitlement has an expiry`);

      const detail = await request(`/publications/${website.publication_id}`, owner);
      assert.equal(detail.response.status, 200);
      assert.equal(detail.body.status, "PUBLISHED");
      const slug = new URL(detail.body.url).pathname.split("/").at(-1);
      assert.match(slug, /^g[A-Za-z0-9_-]{20,40}$/);
      const publicSite = await request(`/publications/${slug}`);
      assert.equal(publicSite.response.status, 200,
        `${label}: public ${workflow.templateId} site resolves without a session`);
      assert.equal(publicSite.body.template_id, workflow.templateId);
      const publicMarker = workflow.templateId === "love-letter"
        ? publicSite.body.data.msg
        : workflow.templateId === "our-memories"
          ? publicSite.body.data.story
          : workflow.templateId === "say-yes"
            ? publicSite.body.data.question
            : publicSite.body.data.message;
      assert.equal(publicMarker, workflow.marker,
        `${label}: ${workflow.templateId} public snapshot matches its saved revision`);
      const foreignDesign = await request(`/designs/${workflow.designId}`, otherOwner);
      assert.equal(foreignDesign.response.status, 404);
      const foreignOrder = await request(`/orders/${workflow.order.body.order_id}/status`, otherOwner);
      assert.equal(foreignOrder.response.status, 404);
      const foreignPublication = await request(`/publications/${website.publication_id}`, otherOwner);
      assert.equal(foreignPublication.response.status, 404);
      const foreignMutation = await request(`/publications/${website.publication_id}/revoke`, otherOwner, {
        method: "POST",
        mutating: true,
        json: { expected_lifecycle_revision: detail.body.lifecycle_revision },
      });
      assert.equal(foreignMutation.response.status, 404);
      if (workflow.templateId === "love-letter") {
        await setPublicationExpiry(website.publication_id, "2000-01-01T00:00:00.000Z");
        const expired = await request(`/publications/${slug}`);
        assert.equal(expired.response.status, 410,
          `${label}: expired ${workflow.templateId} site is not served`);
        const entitlement = await inspectEntitlement(workflow.order.body.order_id);
        assert.equal(entitlement.status, "EXPIRED");
      } else if (workflow.templateId === "say-yes") {
        const revoked = await request(`/publications/${website.publication_id}/revoke`, owner, {
          method: "POST",
          mutating: true,
          json: { expected_lifecycle_revision: detail.body.lifecycle_revision },
        });
        assert.equal(revoked.response.status, 200);
        const revokedEntitlement = await inspectEntitlement(workflow.order.body.order_id);
        assert.equal(revokedEntitlement.status, "REVOKED");
        const unavailable = await request(`/publications/${slug}`);
        assert.equal(unavailable.response.status, 410,
          `${label}: revoked ${workflow.templateId} site is not served`);
      }
      if (inspectOrderArtifacts) {
        const artifacts = await inspectOrderArtifacts(workflow.order.body.order_id);
        assert.deepEqual(artifacts, {
          payments: 1,
          processedEvents: 1,
          publications: 1,
          entitlements: 1,
          fulfillmentJobs: 1,
        }, `${label}: ${workflow.templateId} settlement and fulfillment are idempotent`);
      }
    }
    const invalidSlug = await request("/publications/not-a-valid-slug");
    assert.equal(invalidSlug.response.status, 404,
      `${label}: invalid public slugs are not served`);

    if (failPublicationPublishing && restorePublicationPublishing &&
        inspectPublicationIdentity && recoverFulfillments && inspectFulfillmentJob) {
      const design = await request("/designs", owner, {
        method: "POST",
        mutating: true,
        json: { template_id: "our-universe", schema_version: 1 },
      });
      assert.equal(design.response.status, 201);
      const order = await createRequest(`publication-retry-${randomUUID()}`, design.body.design_id);
      assert.equal(order.response.status, 201);
      await failPublicationPublishing(order.body.order_id);
      const transactionId = `publication-${randomUUID()}`;
      const payload = JSON.stringify({
        id: transactionId,
        accountNumber: receivingAccount,
        code: order.body.payment.reference,
        transferType: "in",
        transferAmount: order.body.total_minor,
      });
      const settled = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: signedHeaders(webhookSecret, payload),
        body: payload,
      });
      assert.equal(settled.response.status, 200);
      const beforeRetry = await inspectFulfillmentJob(order.body.order_id);
      assert.equal(beforeRetry.status, "FAILED");
      const publicationBeforeRetry = await inspectPublicationIdentity(order.body.order_id);
      assert.ok(publicationBeforeRetry?.id);
      assert.ok(publicationBeforeRetry?.slug);
      await restorePublicationPublishing(order.body.order_id);
      await makeFulfillmentJobDue(order.body.order_id);
      const retry = await recoverFulfillments();
      assert.equal(retry.completed, 1);
      const publicationAfterRetry = await inspectPublicationIdentity(order.body.order_id);
      assert.deepEqual(publicationAfterRetry, publicationBeforeRetry,
        `${label}: retry reuses the existing publication ID and public slug`);
      const fulfilled = await request(`/orders/${order.body.order_id}/status`, owner);
      assert.equal(fulfilled.body.status, "FULFILLED");
      assert.equal(fulfilled.body.payment.status, "SUCCEEDED");
      assert.deepEqual(await inspectOrderArtifacts(order.body.order_id), {
        payments: 1,
        processedEvents: 1,
        publications: 1,
        entitlements: 1,
        fulfillmentJobs: 1,
      });
    }

    if (setFulfillmentJobAttempts && inspectFulfillmentJob &&
        failPublicationCreation && restorePublicationCreation && recoverFulfillments) {
      const design = await request("/designs", owner, {
        method: "POST",
        mutating: true,
        json: { template_id: "our-universe", schema_version: 1 },
      });
      assert.equal(design.response.status, 201);
      const order = await createRequest(`manual-fulfillment-${randomUUID()}`, design.body.design_id);
      assert.equal(order.response.status, 201);
      await failPublicationCreation(order.body.order_id);
      const transactionId = `manual-${randomUUID()}`;
      const payload = JSON.stringify({
        id: transactionId,
        accountNumber: receivingAccount,
        code: order.body.payment.reference,
        transferType: "in",
        transferAmount: order.body.total_minor,
      });
      const settled = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: signedHeaders(webhookSecret, payload),
        body: payload,
      });
      assert.equal(settled.response.status, 200);
      await setFulfillmentJobAttempts(order.body.order_id, 7);
      const exhausted = await recoverFulfillments();
      assert.equal(exhausted.manualReview, 1,
        `${label}: exhausting retries moves the paid order to manual review`);
      const job = await inspectFulfillmentJob(order.body.order_id);
      assert.equal(job.status, "MANUAL_REVIEW");
      assert.equal(job.attempts, 8);
      assert.equal(job.next_attempt_at, null);
      assert.equal(job.lease_token, null);
      assert.match(job.last_error_code, /^(DATABASE_ERROR|RANGE_ERROR|TYPE_ERROR|FULFILLMENT_FAILED)$/);
      const stillPaid = await request(`/orders/${order.body.order_id}/status`, owner);
      assert.equal(stillPaid.body.status, "FULFILLING");
      assert.equal(stillPaid.body.payment.status, "SUCCEEDED");
      await restorePublicationCreation(order.body.order_id);
      const noFurtherRetry = await recoverFulfillments();
      assert.equal(noFurtherRetry.attempted, 0,
        `${label}: manual-review jobs stop automatic retries`);
      assert.equal((await inspectFulfillmentJob(order.body.order_id)).status, "MANUAL_REVIEW");
    }
  }

  const mismatchOrder = await createRequest(`mismatch-${randomUUID()}`);
  assert.equal(mismatchOrder.response.status, 201);
  const mismatchTransactionId = String(Number(`${Date.now()}`.slice(-8)) + 2);
  const mismatchPayload = JSON.stringify({
    id: mismatchTransactionId,
    accountNumber: receivingAccount,
    code: mismatchOrder.body.payment.reference,
    transferType: "in",
    transferAmount: mismatchOrder.body.total_minor - 1,
  });
  const mismatch = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, mismatchPayload),
    body: mismatchPayload,
  });
  assert.equal(mismatch.response.status, 200, `${label}: verified mismatch is persisted for review`);
  const manualReview = await request(`/orders/${mismatchOrder.body.order_id}/status`, owner);
  assert.equal(manualReview.body.status, expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW");
  assert.equal(manualReview.body.payment.status, expectedMode === "mock" ? "PENDING" : "MANUAL_REVIEW");
  if (inspectWebhookEvent) {
    const mismatchEvent = await inspectWebhookEvent(mismatchTransactionId);
    assert.equal(mismatchEvent.outcome, "MANUAL_REVIEW");
    assert.equal(mismatchEvent.expected_amount_minor, mismatchOrder.body.total_minor);
    assert.equal(mismatchEvent.actual_amount_minor, mismatchOrder.body.total_minor - 1);
    assert.equal(mismatchEvent.provider_transaction_id, mismatchTransactionId);
    assert.ok(mismatchEvent.processing_attempts >= 1);
  }
  if (tamperOrderPricingSnapshot && restoreOrderPricingSnapshot) {
    const snapshotOrder = await createRequest(`snapshot-mismatch-${randomUUID()}`);
    assert.equal(snapshotOrder.response.status, 201);
    const originalMetadata = await tamperOrderPricingSnapshot(snapshotOrder.body.order_id);
    const snapshotTransactionId = String(Number(`${Date.now()}`.slice(-8)) + 7);
    const snapshotPayload = JSON.stringify({
      id: snapshotTransactionId,
      accountNumber: receivingAccount,
      code: snapshotOrder.body.payment.reference,
      transferType: "in",
      transferAmount: snapshotOrder.body.total_minor,
    });
    const snapshotMismatch = await request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: signedHeaders(webhookSecret, snapshotPayload),
      body: snapshotPayload,
    });
    assert.equal(snapshotMismatch.response.status, 200);
    const unverified = await request(`/orders/${snapshotOrder.body.order_id}/status`, owner);
    assert.notEqual(unverified.body.status, "PAID",
      `${label}: settlement is rejected when payment and saved price snapshot differ`);
    if (inspectWebhookEvent) {
      assert.equal((await inspectWebhookEvent(snapshotTransactionId)).outcome, "MANUAL_REVIEW");
    }
    await restoreOrderPricingSnapshot(snapshotOrder.body.order_id, originalMetadata);
  }
  if (setPaymentCurrency && restorePaymentCurrency) {
    const currencyOrder = await createRequest(`currency-${randomUUID()}`);
    const currencyTransactionId = String(Number(`${Date.now()}`.slice(-8)) + 11);
    const currencyPayload = JSON.stringify({
      id: currencyTransactionId,
      accountNumber: receivingAccount,
      code: currencyOrder.body.payment.reference,
      transferType: "in",
      transferAmount: currencyOrder.body.total_minor,
    });
    await setPaymentCurrency(currencyOrder.body.order_id, "USD");
    try {
      const currencyWebhook = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: signedHeaders(webhookSecret, currencyPayload),
        body: currencyPayload,
      });
      assert.equal(currencyWebhook.response.status, 200);
    } finally {
      await restorePaymentCurrency(currencyOrder.body.order_id);
    }
    const currencyStatus = await request(`/orders/${currencyOrder.body.order_id}/status`, owner);
    assert.equal(currencyStatus.body.status,
      expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW",
      `${label}: mismatched payment currency cannot settle the order`);
    if (expectedMode === "mock") assert.equal(currencyStatus.body.payment.status, "PENDING");
    if (inspectWebhookEvent) {
      const currencyEvent = await inspectWebhookEvent(currencyTransactionId);
      assert.equal(currencyEvent.outcome, "MANUAL_REVIEW");
    }
  }
  const referenceOrder = await createRequest(`reference-${randomUUID()}`);
  const referenceTransactionId = String(Number(`${Date.now()}`.slice(-8)) + 12);
  const referencePayload = JSON.stringify({
    id: referenceTransactionId,
    accountNumber: receivingAccount,
    code: `${referenceOrder.body.payment.reference}X`,
    transferType: "in",
    transferAmount: referenceOrder.body.total_minor,
  });
  const referenceWebhook = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, referencePayload),
    body: referencePayload,
  });
  assert.equal(referenceWebhook.response.status, 200);
  const referenceStatus = await request(`/orders/${referenceOrder.body.order_id}/status`, owner);
  assert.equal(referenceStatus.body.status, "AWAITING_PAYMENT",
    `${label}: a mismatched payment reference is rejected without settling the order`);
  assert.equal(referenceStatus.body.payment.status, "PENDING");
  if (inspectWebhookEvent) {
    const referenceEvent = await inspectWebhookEvent(referenceTransactionId);
    assert.equal(referenceEvent.outcome, "MANUAL_REVIEW");
  }

  const wrongAccountOrder = await createRequest(`account-${randomUUID()}`);
  const wrongAccountPayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 3,
    accountNumber: "0000000001",
    code: wrongAccountOrder.body.payment.reference,
    transferType: "in",
    transferAmount: wrongAccountOrder.body.total_minor,
  });
  const wrongAccount = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, wrongAccountPayload),
    body: wrongAccountPayload,
  });
  assert.equal(wrongAccount.response.status, 200);
  const accountReview = await request(`/orders/${wrongAccountOrder.body.order_id}/status`, owner);
  assert.equal(accountReview.body.status, expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW");
  if (expectedMode === "mock") assert.equal(accountReview.body.payment.status, "PENDING");

  const overpaymentOrder = await createRequest(`overpayment-${randomUUID()}`);
  const overpaymentPayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 8,
    accountNumber: receivingAccount,
    code: overpaymentOrder.body.payment.reference,
    transferType: "in",
    transferAmount: overpaymentOrder.body.total_minor + 1,
  });
  const overpayment = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, overpaymentPayload),
    body: overpaymentPayload,
  });
  assert.equal(overpayment.response.status, 200);
  const overpaymentReview = await request(`/orders/${overpaymentOrder.body.order_id}/status`, owner);
  assert.equal(overpaymentReview.body.status, expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW",
    `${label}: overpayment never marks an order paid`);
  if (expectedMode === "mock") assert.equal(overpaymentReview.body.payment.status, "PENDING");
  if (assertRecoveryIgnoresOrder) {
    await assertRecoveryIgnoresOrder(overpaymentOrder.body.order_id);
  }

  const competingOrder = await createRequest(`competing-${randomUUID()}`);
  assert.equal(competingOrder.response.status, 201);
  const transactionIds = [Date.now() * 10 + 1, Date.now() * 10 + 2];
  const competingDeliveries = await Promise.all(transactionIds.map((id) => {
    const body = JSON.stringify({
      id,
      accountNumber: receivingAccount,
      code: competingOrder.body.payment.reference,
      transferType: "in",
      transferAmount: competingOrder.body.total_minor,
    });
    return request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: signedHeaders(webhookSecret, body),
      body,
    });
  }));
  assert.deepEqual(competingDeliveries.map((item) => item.response.status), [200, 200]);
  const competingStatus = await request(`/orders/${competingOrder.body.order_id}/status`, owner);
  assert.equal(competingStatus.body.status, "FULFILLED",
    `${label}: concurrent different transactions cannot prevent verified fulfillment`);
  if (inspectWebhookOutcomes) {
    const outcomes = await inspectWebhookOutcomes(transactionIds.map(String));
    assert.deepEqual(outcomes.sort(), ["MANUAL_REVIEW", "PROCESSED"],
      `${label}: only the transaction linked to the payment is processed`);
  }
  let collidingTransactionId = String(JSON.parse(validPayload).id);
  if (inspectWebhookEvent) {
    for (const candidate of transactionIds) {
      const event = await inspectWebhookEvent(String(candidate));
      if (event.outcome === "PROCESSED") {
        collidingTransactionId = String(candidate);
        break;
      }
    }
  }
  const webhookEventBeforeCollision = inspectWebhookEvent
    ? await inspectWebhookEvent(collidingTransactionId)
    : null;
  const evidenceOwnerBeforeCollision = inspectSettlementEvidenceOwner
    ? await inspectSettlementEvidenceOwner(collidingTransactionId)
    : null;
  if (evidenceOwnerBeforeCollision) {
    assert.equal(evidenceOwnerBeforeCollision.length, 1,
      `${label}: source transaction has exactly one evidence owner before collision`);
  }
  const ordersBeforeIndependentPurchase = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const duplicateOrderKey = `same-transaction-${randomUUID()}`;
  const duplicateOrder = await createRequest(duplicateOrderKey);
  assert.equal(duplicateOrder.response.status, 201,
    `${label}: a distinct key starts an intentional repeat purchase`);
  assert.notEqual(duplicateOrder.body.order_id, created.body.order_id);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeIndependentPurchase + 1,
      `${label}: a distinct key creates one independent order`);
  }
  await assertSingleOrderPayment(duplicateOrder.body.order_id,
    "independent purchase creates exactly one payment");
  if (setLegacyRenewalRequestHash) {
    await setLegacyRenewalRequestHash(duplicateOrder.body.order_id);
    const legacyReplay = await createRequest(duplicateOrderKey);
    assert.equal(legacyReplay.response.status, 200,
      `${label}: legacy implicit-renewal hash remains replayable`);
    assert.equal(legacyReplay.body.order_id, duplicateOrder.body.order_id);
    await assertSingleOrderPayment(duplicateOrder.body.order_id,
      "legacy implicit-renewal replay creates no payment");
  }
  const duplicateTransactionPayload = JSON.stringify({
    id: collidingTransactionId,
    accountNumber: receivingAccount,
    code: duplicateOrder.body.payment.reference,
    transferType: "in",
    transferAmount: duplicateOrder.body.total_minor,
  });
  const collision = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, duplicateTransactionPayload),
    body: duplicateTransactionPayload,
  });
  assert.equal(collision.response.status, 200);
  if (inspectWebhookEvent) {
    const collisionEvent = await inspectWebhookEvent(collidingTransactionId);
    assert.equal(collisionEvent.outcome, "MANUAL_REVIEW");
    assert.match(String(collisionEvent.review_reason ?? ""),
      /Duplicate provider transaction ID has a different payload/);
    assert.ok(String(collisionEvent.review_reason ?? "")
      .includes(`payment_reference=${duplicateOrder.body.payment.reference}`),
    `${label}: collision review retains the conflicting payment reference`);
    for (const field of [
      "event_id",
      "payload_hash",
      "raw_payload",
      "provider_transaction_id",
      "order_reference",
      "expected_amount_minor",
      "actual_amount_minor",
      "processed_at",
      "processing_attempts",
    ]) {
      assert.equal(collisionEvent[field], webhookEventBeforeCollision[field],
        `${label}: hash collision preserves original ${field}`);
    }
  }
  if (callFulfillmentForOrder) {
    const collisionFulfillment = await callFulfillmentForOrder(duplicateOrder.body.order_id);
    assert.equal(collisionFulfillment.completed, false,
      `${label}: a collision-reviewed second order cannot enter fulfillment`);
  }
  const collisionReview = await request(`/orders/${duplicateOrder.body.order_id}/status`, owner);
  assert.equal(collisionReview.body.status, expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW",
    `${label}: one provider transaction cannot pay a second order`);
  if (inspectSettlementEvidence) {
    assert.equal(await inspectSettlementEvidence(collidingTransactionId), 1,
      `${label}: a colliding source transaction is not reassigned`);
  }
  if (inspectSettlementEvidenceOwner && evidenceOwnerBeforeCollision) {
    assert.deepEqual(
      await inspectSettlementEvidenceOwner(collidingTransactionId),
      evidenceOwnerBeforeCollision,
      `${label}: a colliding source transaction retains its original payment owner`,
    );
    assert.notEqual(evidenceOwnerBeforeCollision[0].order_id, duplicateOrder.body.order_id,
      `${label}: the second order never owns the existing transaction evidence`);
  }

  const expiredKey = `expired-${randomUUID()}`;
  const expiredOrder = await createRequest(expiredKey);
  assert.equal(expiredOrder.response.status, 201);
  if (expireOrder) await expireOrder(expiredOrder.body.order_id);
  const expiredStatus = await request(`/orders/${expiredOrder.body.order_id}/status`, owner);
  assert.equal(expiredStatus.body.status, "EXPIRED", `${label}: pending order expires server-side`);
  const ordersBeforeExpiredReplay = countOrdersForDesign
    ? await countOrdersForDesign(designId)
    : null;
  const expiredReplay = await createRequest(expiredKey);
  assert.equal(expiredReplay.response.status, 200);
  assert.equal(expiredReplay.body.order_id, expiredOrder.body.order_id);
  assert.equal(expiredReplay.body.status, "EXPIRED",
    `${label}: replay preserves expired status`);
  if (countOrdersForDesign) {
    assert.equal(await countOrdersForDesign(designId), ordersBeforeExpiredReplay,
      `${label}: expired replay creates no order`);
  }
  await assertSingleOrderPayment(expiredOrder.body.order_id,
    "expired replay preserves the single payment");
  const latePayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 4,
    accountNumber: receivingAccount,
    code: expiredOrder.body.payment.reference,
    transferType: "in",
    transferAmount: expiredOrder.body.total_minor,
  });
  const late = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, latePayload),
    body: latePayload,
  });
  assert.equal(late.response.status, 200);
  const lateReview = await request(`/orders/${expiredOrder.body.order_id}/status`, owner);
  assert.equal(lateReview.body.status, expectedMode === "mock" ? "EXPIRED" : "MANUAL_REVIEW",
    `${label}: late transfer is reviewed, not paid`);

  if (cancelOrder) {
    const cancelledKey = `cancelled-${randomUUID()}`;
    const cancelledOrder = await createRequest(cancelledKey);
    await cancelOrder(cancelledOrder.body.order_id);
    const cancelledPayload = JSON.stringify({
      id: Number(`${Date.now()}`.slice(-8)) + 9,
      accountNumber: receivingAccount,
      code: cancelledOrder.body.payment.reference,
      transferType: "in",
      transferAmount: cancelledOrder.body.total_minor,
    });
    const cancelledWebhook = await request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: signedHeaders(webhookSecret, cancelledPayload),
      body: cancelledPayload,
    });
    assert.equal(cancelledWebhook.response.status, 200);
    const cancelledStatus = await request(`/orders/${cancelledOrder.body.order_id}/status`, owner);
    assert.equal(cancelledStatus.body.status, expectedMode === "mock" ? "CANCELLED" : "MANUAL_REVIEW",
      `${label}: a late transfer cannot pay a cancelled order`);
    const ordersBeforeCancelledReplay = countOrdersForDesign
      ? await countOrdersForDesign(designId)
      : null;
    const cancelledReplay = await createRequest(cancelledKey);
    assert.equal(cancelledReplay.response.status, 200);
    assert.equal(cancelledReplay.body.order_id, cancelledOrder.body.order_id);
    assert.equal(cancelledReplay.body.status, expectedMode === "mock" ? "CANCELLED" : "MANUAL_REVIEW",
      `${label}: replay preserves cancelled or review status`);
    if (countOrdersForDesign) {
      assert.equal(await countOrdersForDesign(designId), ordersBeforeCancelledReplay,
        `${label}: cancelled replay creates no order`);
    }
    await assertSingleOrderPayment(cancelledOrder.body.order_id,
      "cancelled replay preserves the single payment");
    if (assertRecoveryIgnoresOrder) {
      await assertRecoveryIgnoresOrder(cancelledOrder.body.order_id);
    }
  }
  if (assertRecoveryIgnoresOrder) {
    await assertRecoveryIgnoresOrder(expiredOrder.body.order_id);
  }

  if (failSettlementStep && restoreSettlementStep && inspectSettlementState) {
    for (const [step, title] of [
      ["evidence", "evidence insertion"],
      ["payment", "payment update"],
      ["order", "order update"],
      ["webhook-outcome", "webhook outcome update"],
      ["fulfillment-job", "fulfillment job insertion"],
    ]) {
      if (resetDesignCreateRateLimit) await resetDesignCreateRateLimit(ownerEmail);
      const rollbackDesign = await request("/designs", owner, {
        method: "POST",
        mutating: true,
        json: { template_id: "our-universe", schema_version: 1 },
      });
      assert.equal(rollbackDesign.response.status, 201,
        `${label}: create an isolated design for ${title} rollback`);
      const failedOrder = await createRequest(
        `rollback-${step}-${randomUUID()}`,
        rollbackDesign.body.design_id,
      );
      const transactionId = `rollback-${step}-${randomUUID()}`;
      const payload = JSON.stringify({
        id: transactionId,
        accountNumber: receivingAccount,
        code: failedOrder.body.payment.reference,
        transferType: "in",
        transferAmount: failedOrder.body.total_minor,
      });
      await failSettlementStep(step, failedOrder.body.order_id);
      try {
        const failedProcessing = await request("/payments/sepay/webhook", null, {
          method: "POST",
          headers: signedHeaders(webhookSecret, payload),
          body: payload,
        });
        assert.equal(failedProcessing.response.status, 500,
          `${label}: forced ${title} failure is retriable`);
        assert.deepEqual(
          await inspectSettlementState(failedOrder.body.order_id, transactionId),
          {
            order_status: "AWAITING_PAYMENT",
            payment_status: "PENDING",
            provider_payment_id: null,
            review_required: 0,
            payment_review_required: 0,
            webhook_outcome: "RECEIVED",
            evidence_count: 0,
            fulfillment_job_status: null,
            fulfillment_job_count: 0,
            publication_count: 0,
          },
          `${label}: ${title} failure rolls back every settlement write`,
        );
      } finally {
        await restoreSettlementStep(step);
      }

      const retried = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: signedHeaders(webhookSecret, payload),
        body: payload,
      });
      assert.equal(retried.response.status, 200,
        `${label}: valid retry after ${title} rollback is accepted`);
      assert.deepEqual(
        await inspectSettlementState(failedOrder.body.order_id, transactionId),
        {
          order_status: "FULFILLED",
          payment_status: "SUCCEEDED",
          provider_payment_id: transactionId,
          review_required: 0,
          payment_review_required: 0,
          webhook_outcome: "PROCESSED",
          evidence_count: 1,
          fulfillment_job_status: "COMPLETED",
          fulfillment_job_count: 1,
          publication_count: 1,
        },
        `${label}: retry after ${title} failure creates one settlement and fulfillment`,
      );
    }
  }

  if (seedRecoveryOrder && inspectSettlementState &&
      callFulfillmentForOrder && recoverFulfillments) {
    for (const evidenceCase of ["missing", "revoked", "mismatched", "api-only"]) {
      const recoveryOrder = await createRequest(`recovery-${evidenceCase}-${randomUUID()}`);
      const transactionId = await seedRecoveryOrder(recoveryOrder.body.order_id, evidenceCase);
      const direct = await callFulfillmentForOrder(recoveryOrder.body.order_id);
      assert.equal(direct.completed, false,
        `${label}: direct fulfillment rejects ${evidenceCase} evidence`);
      const recovery = await recoverFulfillments();
      assert.equal(recovery.attempted, 0,
        `${label}: recovery does not authorize ${evidenceCase} evidence`);
      assert.deepEqual(
        await inspectSettlementState(recoveryOrder.body.order_id, transactionId),
        {
          order_status: "PAID",
          payment_status: "SUCCEEDED",
          provider_payment_id: evidenceCase === "api-only" ? null : transactionId,
          review_required: 0,
          payment_review_required: 0,
          webhook_outcome: evidenceCase === "revoked" || evidenceCase === "mismatched"
            ? "PROCESSED"
            : null,
          evidence_count: evidenceCase === "missing" || evidenceCase === "api-only" ? 0 : 1,
          fulfillment_job_status: "PENDING",
          fulfillment_job_count: 1,
          publication_count: 0,
        },
        `${label}: ${evidenceCase} evidence leaves recovery artifacts untouched`,
      );
    }
  }

  if (setManualReviewFlags && insertPendingFulfillmentJob &&
      inspectSettlementState && inspectWebhookEvent &&
      callFulfillmentForOrder && recoverFulfillments) {
    const reviewOrder = await createRequest(`manual-review-${randomUUID()}`);
    const transactionId = `manual-review-${randomUUID()}`;
    await setManualReviewFlags(reviewOrder.body.order_id);
    const payload = JSON.stringify({
      id: transactionId,
      accountNumber: receivingAccount,
      code: reviewOrder.body.payment.reference,
      transferType: "in",
      transferAmount: reviewOrder.body.total_minor,
    });
    const rejectedSettlement = await request("/payments/sepay/webhook", null, {
      method: "POST",
      headers: signedHeaders(webhookSecret, payload),
      body: payload,
    });
    assert.equal(rejectedSettlement.response.status, 200);
    assert.equal((await inspectWebhookEvent(transactionId)).outcome, "MANUAL_REVIEW",
      `${label}: an already flagged payment remains in manual review`);
    await insertPendingFulfillmentJob(reviewOrder.body.order_id);
    const direct = await callFulfillmentForOrder(reviewOrder.body.order_id);
    assert.equal(direct.completed, false,
      `${label}: direct fulfillment rejects a manual-review payment`);
    const recovery = await recoverFulfillments();
    assert.equal(recovery.attempted, 0,
      `${label}: recovery cannot fulfill a manual-review payment`);
    assert.deepEqual(
      await inspectSettlementState(reviewOrder.body.order_id, transactionId),
      {
        order_status: "AWAITING_PAYMENT",
        payment_status: "PENDING",
        provider_payment_id: null,
        review_required: 1,
        payment_review_required: 1,
        webhook_outcome: "MANUAL_REVIEW",
        evidence_count: 0,
        fulfillment_job_status: "PENDING",
        fulfillment_job_count: 1,
        publication_count: 0,
      },
      `${label}: manual-review settlement and recovery produce no paid artifacts`,
    );
  }

  const outgoingOrder = await createRequest(`outgoing-${randomUUID()}`);
  const outgoingPayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 5,
    accountNumber: receivingAccount,
    code: outgoingOrder.body.payment.reference,
    transferType: "out",
    transferAmount: outgoingOrder.body.total_minor,
  });
  const outgoing = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, outgoingPayload),
    body: outgoingPayload,
  });
  assert.equal(outgoing.response.status, 200);
  const outgoingReview = await request(`/orders/${outgoingOrder.body.order_id}/status`, owner);
  assert.equal(outgoingReview.body.status, expectedMode === "mock" ? "AWAITING_PAYMENT" : "MANUAL_REVIEW");
  if (expectedMode === "mock") assert.equal(outgoingReview.body.payment.status, "PENDING");
  if (assertRecoveryIgnoresOrder) {
    await assertRecoveryIgnoresOrder(outgoingOrder.body.order_id, true);
  }

  const unmatchedPayload = JSON.stringify({
    id: Number(`${Date.now()}`.slice(-8)) + 6,
    accountNumber: receivingAccount,
    code: "CRFNOTANORDER",
    transferType: "in",
    transferAmount: TEST_TOTAL_VND,
  });
  const unmatched = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, unmatchedPayload),
    body: unmatchedPayload,
  });
  assert.equal(unmatched.response.status, 200, `${label}: unmatched transfer is durably acknowledged`);

  const malformedPayload = "{";
  const malformed = await request("/payments/sepay/webhook", null, {
    method: "POST",
    headers: signedHeaders(webhookSecret, malformedPayload),
    body: malformedPayload,
  });
  assert.equal(malformed.response.status, 200, `${label}: signed malformed payload is retained for review`);

  if (setPublicationExpiry && deactivateTemplatePrice && inspectEntitlement) {
    const websites = await request("/publications", owner);
    assert.equal(websites.response.status, 200, `${label}: load owned publication for renewal tests`);
    const website = websites.body.websites.find((item) => item.design_id === designId);
    assert.ok(website?.publication_id, `${label}: initial paid order creates a publication`);
    const publication = await request(`/publications/${website.publication_id}`, owner);
    assert.equal(publication.response.status, 200);
    const originalUrl = publication.body.url;
    await deactivateTemplatePrice();
    await setPublicationExpiry(website.publication_id, "2099-01-31T12:00:00.000Z");
    if (testStandardPricing) {
      const standardRenewal = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `standard-renewal-${randomUUID()}` },
        json: {
          design_id: designId,
          renewal_publication_id: website.publication_id,
          duration_type: "monthly",
          hosting_months: 3,
        },
      });
      assert.equal(standardRenewal.response.status, 201,
        `${label}: standard renewal does not require an active template price`);
      assert.equal(standardRenewal.body.total_minor, 30_000,
        `${label}: standard renewal charges 10,000 VND per renewed month`);
      assert.equal(standardRenewal.body.pricing_snapshot.hosting_charge_minor, 30_000);
      assert.equal(standardRenewal.body.pricing_snapshot.pricing_version, "standard-v1");
      assert.equal(standardRenewal.body.storage_plan.id, "3-months");
      assert.equal(standardRenewal.body.storage_plan.duration_months, 3);
      const lifetimeUpgrade = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `lifetime-upgrade-${randomUUID()}` },
        json: {
          design_id: designId,
          renewal_publication_id: website.publication_id,
          duration_type: "lifetime",
          hosting_months: null,
        },
      });
      assert.equal(lifetimeUpgrade.response.status, 422,
        `${label}: renewal cannot invent an unapproved Lifetime upgrade price`);
      assert.equal(lifetimeUpgrade.body.error.code, "PRICE_UNAVAILABLE");
    }

    const submitRenewal = (planId, idempotencyKey = randomUUID()) => request("/orders", owner, {
      method: "POST",
      mutating: true,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": `renewal-${idempotencyKey}`,
      },
      body: JSON.stringify({
        design_id: designId,
        renewal_publication_id: website.publication_id,
        storage_plan_id: planId,
        asset_consents: [],
      }),
    });
    if (setPublicationEntitlementStatus && countOrdersForDesign) {
      const before = await countOrdersForDesign(designId);
      await setPublicationEntitlementStatus(website.publication_id, "REVOKED");
      const rejected = await submitRenewal("1-month");
      assert.equal(rejected.response.status, 409,
        `${label}: renewal requires a valid active or expired entitlement`);
      assert.equal(rejected.body.error.code, "ENTITLEMENT_UNAVAILABLE");
      assert.equal(await countOrdersForDesign(designId), before,
        `${label}: invalid entitlement does not create a renewal order`);
      await setPublicationEntitlementStatus(website.publication_id, "ACTIVE");
    }
    if (otherOwner && countOrdersForDesign) {
      const before = await countOrdersForDesign(designId);
      const foreignRenewal = await request("/orders", otherOwner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `foreign-renewal-${randomUUID()}` },
        json: {
          design_id: designId,
          renewal_publication_id: website.publication_id,
          duration_type: "monthly",
          hosting_months: 1,
        },
      });
      assert.equal(foreignRenewal.response.status, 404,
        `${label}: a different customer cannot renew this publication`);
      assert.equal(await countOrdersForDesign(designId), before,
        `${label}: cross-owner renewal does not create an order`);
    }
    if (cancelOrder) {
      const expiryBefore = (await request("/publications", owner)).body.websites
        .find((item) => item.publication_id === website.publication_id)?.expires_at;
      const unpaid = await submitRenewal("1-month");
      assert.equal(unpaid.response.status, 201);
      await cancelOrder(unpaid.body.order_id);
      const expiryAfter = (await request("/publications", owner)).body.websites
        .find((item) => item.publication_id === website.publication_id)?.expires_at;
      assert.equal(expiryAfter, expiryBefore,
        `${label}: unpaid/cancelled renewal does not extend persisted publication expiry`);
    }
    const addMonths = (value, months) => {
      const start = new Date(value);
      const day = start.getUTCDate();
      start.setUTCDate(1);
      start.setUTCMonth(start.getUTCMonth() + months);
      const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate();
      start.setUTCDate(Math.min(day, lastDay));
      return start.toISOString();
    };
    let transactionSequence = 0;
    const makeRenewalPayment = (order) => {
      const transactionId = String(Date.now() * 100 + ++transactionSequence);
      const payload = JSON.stringify({
        id: transactionId,
        accountNumber: receivingAccount,
        code: order.body.payment.reference,
        transferType: "in",
        transferAmount: order.body.total_minor,
      });
      const options = {
        method: "POST",
        headers: signedHeaders(webhookSecret, payload),
        body: payload,
      };
      return options;
    };
    const confirmRenewal = async (order) => {
      const options = makeRenewalPayment(order);
      const [firstDelivery, duplicateDelivery] = await Promise.all([
        request("/payments/sepay/webhook", null, options),
        request("/payments/sepay/webhook", null, options),
      ]);
      assert.deepEqual(
        [firstDelivery.response.status, duplicateDelivery.response.status].sort(),
        [200, 200],
        `${label}: duplicate renewal webhook delivery is acknowledged`,
      );
      const status = await request(`/orders/${order.body.order_id}/status`, owner);
      assert.equal(status.body.status, "FULFILLED", `${label}: renewal fulfillment completes`);
      return { options };
    };

    if (failPublicationPublishing && restorePublicationPublishing &&
        inspectFulfillmentJob && inspectEntitlement && inspectPublicationIdentity &&
        makeFulfillmentJobDue && recoverFulfillments) {
      const currentPublication = await request(`/publications/${website.publication_id}`, owner);
      assert.equal(currentPublication.response.status, 200);
      const unpublish = await request(`/publications/${website.publication_id}/unpublish`, owner, {
        method: "POST",
        mutating: true,
        json: { expected_lifecycle_revision: currentPublication.body.lifecycle_revision },
      });
      assert.equal(unpublish.response.status, 200);

      const renewal = await submitRenewal("1-month");
      assert.equal(renewal.response.status, 201);
      await failPublicationPublishing(renewal.body.order_id);
      const paymentOptions = makeRenewalPayment(renewal);
      const firstDelivery = await request("/payments/sepay/webhook", null, paymentOptions);
      assert.equal(firstDelivery.response.status, 200);
      const failedJob = await inspectFulfillmentJob(renewal.body.order_id);
      assert.equal(failedJob.status, "FAILED");
      const entitlementBeforeRetry = await inspectEntitlement(renewal.body.order_id);
      assert.equal(entitlementBeforeRetry.status, "ACTIVE",
        `${label}: entitlement is durably recorded before publication retry`);
      const replay = await request("/payments/sepay/webhook", null, paymentOptions);
      assert.equal(replay.response.status, 200);
      assert.deepEqual(await inspectEntitlement(renewal.body.order_id), entitlementBeforeRetry,
        `${label}: webhook replay does not apply the renewal twice`);

      const stillPaid = await request(`/orders/${renewal.body.order_id}/status`, owner);
      assert.equal(stillPaid.body.status, "FULFILLING");
      assert.equal(stillPaid.body.payment.status, "SUCCEEDED");
      const publicationBeforeRetry = await inspectPublicationIdentity(renewal.body.order_id);
      assert.deepEqual(publicationBeforeRetry, {
        id: website.publication_id,
        slug: new URL(currentPublication.body.url).pathname.split("/").at(-1),
      });

      await restorePublicationPublishing(renewal.body.order_id);
      await makeFulfillmentJobDue(renewal.body.order_id);
      const recovered = await recoverFulfillments();
      assert.equal(recovered.completed, 1,
        `${label}: evidence-backed renewal recovery completes; job=${JSON.stringify(
          await inspectFulfillmentJob(renewal.body.order_id),
        )}`);
      assert.equal((await request(`/orders/${renewal.body.order_id}/status`, owner)).body.status, "FULFILLED");
      assert.deepEqual(await inspectEntitlement(renewal.body.order_id), entitlementBeforeRetry,
        `${label}: recovery reuses the entitlement without extending it twice`);
      assert.deepEqual(await inspectPublicationIdentity(renewal.body.order_id), publicationBeforeRetry,
        `${label}: renewal retry preserves the publication identity and URL`);
      await setPublicationExpiry(website.publication_id, "2099-01-31T12:00:00.000Z");
    }

    const concurrentKey = randomUUID();
    const [renewalA, renewalB] = await Promise.all([
      submitRenewal("1-month", concurrentKey),
      submitRenewal("1-month", concurrentKey),
    ]);
    assert.ok([200, 201].includes(renewalA.response.status));
    assert.ok([200, 201].includes(renewalB.response.status));
    assert.equal(renewalA.body.order_id, renewalB.body.order_id,
      `${label}: concurrent renewal requests with one idempotency key share one order`);
    assert.equal(renewalA.body.total_minor, TEST_STORAGE_AMOUNT_VND,
      `${label}: renewal uses only the server-side storage price`);

    let expectedExpiry = "2099-01-31T12:00:00.000Z";
    const concurrentRenewals = await Promise.all([
      submitRenewal("1-month"),
      submitRenewal("1-month"),
    ]);
    assert.ok(concurrentRenewals.every((renewal) => renewal.response.status === 201),
      `${label}: distinct concurrent renewal orders can be created`);
    assert.notEqual(concurrentRenewals[0].body.order_id, concurrentRenewals[1].body.order_id);
    const concurrentResults = await Promise.all(concurrentRenewals.map((order) =>
      request("/payments/sepay/webhook", null, makeRenewalPayment(order))));
    assert.ok(concurrentResults.every((result) => result.response.status === 200),
      `${label}: concurrent paid renewal webhooks are acknowledged`);
    for (const order of concurrentRenewals) {
      const status = await request(`/orders/${order.body.order_id}/status`, owner);
      assert.equal(status.body.status, "FULFILLED",
        `${label}: distinct concurrent renewal orders both fulfill`);
    }
    const concurrentEntitlements = await Promise.all(concurrentRenewals.map((order) =>
      inspectEntitlement(order.body.order_id)));
    const orderedEntitlements = concurrentEntitlements.sort((left, right) =>
      left.starts_at.localeCompare(right.starts_at));
    const firstConcurrentExpiry = addMonths(expectedExpiry, 1);
    expectedExpiry = addMonths(firstConcurrentExpiry, 1);
    assert.equal(orderedEntitlements[0].previous_expires_at, "2099-01-31T12:00:00.000Z");
    assert.equal(orderedEntitlements[0].expires_at, firstConcurrentExpiry);
    assert.equal(orderedEntitlements[1].previous_expires_at, firstConcurrentExpiry);
    assert.equal(orderedEntitlements[1].expires_at, expectedExpiry,
      `${label}: concurrent renewals do not lose an extension`);

    const firstRenewal = await confirmRenewal(renewalA);
    let firstEntitlement = await inspectEntitlement(renewalA.body.order_id);
    assert.equal(firstEntitlement.starts_at, expectedExpiry);
    assert.equal(firstEntitlement.previous_expires_at, expectedExpiry);
    expectedExpiry = addMonths(expectedExpiry, 1);
    assert.equal(firstEntitlement.expires_at, expectedExpiry,
      `${label}: one-month renewal uses calendar-month arithmetic at month end`);

    await request("/payments/sepay/webhook", null, firstRenewal.options);
    firstEntitlement = await inspectEntitlement(renewalA.body.order_id);
    assert.equal(firstEntitlement.expires_at, expectedExpiry,
      `${label}: replaying a processed renewal webhook does not extend twice`);

    for (const [planId, months] of [["3-months", 3], ["6-months", 6], ["12-months", 12]]) {
      const renewal = await submitRenewal(planId);
      assert.equal(renewal.response.status, 201, `${label}: create ${planId} extension`);
      assert.equal(renewal.body.total_minor, TEST_STORAGE_AMOUNT_VND);
      await confirmRenewal(renewal);
      const entitlement = await inspectEntitlement(renewal.body.order_id);
      assert.equal(entitlement.previous_expires_at, expectedExpiry);
      assert.equal(entitlement.starts_at, expectedExpiry);
      expectedExpiry = addMonths(expectedExpiry, months);
      assert.equal(entitlement.expires_at, expectedExpiry,
        `${label}: ${planId} renewal extends from the existing expiry`);
    }
    if (testStandardPricing) {
      const customRenewal = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `custom-renewal-${randomUUID()}` },
        json: {
          design_id: designId,
          renewal_publication_id: website.publication_id,
          duration_type: "monthly",
          hosting_months: 2,
        },
      });
      assert.equal(customRenewal.response.status, 201,
        `${label}: custom-month renewal can be ordered`);
      assert.equal(customRenewal.body.total_minor, 20_000);
      assert.deepEqual(customRenewal.body.storage_plan, {
        id: "custom-2-months",
        title: "2 tháng",
        duration_months: 2,
        lifetime: false,
      });
      const previousExpiry = expectedExpiry;
      await confirmRenewal(customRenewal);
      const entitlement = await inspectEntitlement(customRenewal.body.order_id);
      expectedExpiry = addMonths(expectedExpiry, 2);
      assert.equal(entitlement.duration_months, 2);
      assert.equal(entitlement.previous_expires_at, previousExpiry);
      assert.equal(entitlement.expires_at, expectedExpiry,
        `${label}: custom-month renewal duration is persisted and extended exactly`);
    }

    const afterActiveRenewals = await request(`/publications/${website.publication_id}`, owner);
    assert.equal(afterActiveRenewals.body.url, originalUrl, `${label}: active renewal preserves the slug`);
    assert.equal(afterActiveRenewals.body.expires_at, expectedExpiry);

    await setPublicationExpiry(website.publication_id, "2000-01-01T00:00:00.000Z");
    const slug = new URL(originalUrl).pathname.split("/").at(-1);
    const expiredRead = await request(`/publications/${slug}`);
    assert.equal(expiredRead.response.status, 410, `${label}: expired recipient content is denied`);
    const expiredRenewal = await submitRenewal("3-months");
    assert.equal(expiredRenewal.response.status, 201);
    await confirmRenewal(expiredRenewal);
    const expiredEntitlement = await inspectEntitlement(expiredRenewal.body.order_id);
    assert.equal(expiredEntitlement.starts_at, expiredEntitlement.activated_at,
      `${label}: renewal after expiry starts when payment is confirmed`);
    assert.equal(expiredEntitlement.previous_expires_at, "2000-01-01T00:00:00.000Z");
    assert.equal(expiredEntitlement.expires_at, addMonths(expiredEntitlement.activated_at, 3));
    const restored = await request(`/publications/${slug}`);
    assert.equal(restored.response.status, 200, `${label}: verified renewal restores the stable URL`);
    const stableUrl = await request(`/publications/${website.publication_id}`, owner);
    assert.equal(stableUrl.body.url, originalUrl);

    const lifetimeOrder = await submitRenewal("lifetime");
    assert.equal(lifetimeOrder.response.status, 201);
    await confirmRenewal(lifetimeOrder);
    const lifetimeEntitlement = await inspectEntitlement(lifetimeOrder.body.order_id);
    assert.equal(lifetimeEntitlement.status, "LIFETIME");
    assert.equal(lifetimeEntitlement.expires_at, null);
    const lifetimePublication = await request(`/publications/${website.publication_id}`, owner);
    assert.equal(lifetimePublication.body.expires_at, null);
    assert.equal(lifetimePublication.body.url, originalUrl);
    const unnecessaryRenewal = await submitRenewal("1-month");
    assert.equal(unnecessaryRenewal.response.status, 409);
    assert.equal(unnecessaryRenewal.body.error.code, "LIFETIME_ACTIVE");
  }
}
