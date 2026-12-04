import type { Env } from "../types.ts";

export type PaymentProviderId = "MOCK" | "SEPAY" | "MANUAL_BANK_TRANSFER";
export type PaymentMode = "mock" | "sepay-test" | "manual-bank-transfer";

export interface PaymentEnvironmentPolicy {
  provider: PaymentProviderId | null;
  mode: PaymentMode | null;
  orderCreationEnabled: boolean;
  sepayWebhookEnabled: boolean;
  fulfillmentEnabled: boolean;
  testDataOnly: boolean;
}

const disabledPolicy: PaymentEnvironmentPolicy = {
  provider: null,
  mode: null,
  orderCreationEnabled: false,
  sepayWebhookEnabled: false,
  fulfillmentEnabled: false,
  testDataOnly: false,
};

export function parseTestAllowedEmails(value: string | undefined): string[] | null {
  if (!value) return null;
  const emails = value.split(",").map((email) => email.trim().toLowerCase());
  if (emails.length > 20 ||
      emails.some((email) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) ||
      new Set(emails).size !== emails.length) {
    return null;
  }
  return emails;
}

export function validProductionTestPaymentConfiguration(config: {
  enabled?: string;
  webhookSecret?: string;
  bankCode?: string;
  bankAccount?: string;
  allowedEmails?: string;
}): boolean {
  return config.enabled === "true" &&
    Boolean(config.webhookSecret) &&
    (config.webhookSecret?.length ?? 0) >= 32 &&
    (config.webhookSecret?.length ?? 0) <= 256 &&
    config.webhookSecret?.trim() === config.webhookSecret &&
    Boolean(config.bankCode) &&
    /^[A-Z0-9]{2,20}$/i.test(config.bankCode ?? "") &&
    Boolean(config.bankAccount) &&
    /^\d{5,20}$/.test(config.bankAccount ?? "") &&
    parseTestAllowedEmails(config.allowedEmails) !== null;
}

export function isTestOrderEmailAllowed(
  env: Pick<Env, "ENVIRONMENT" | "PRODUCTION_TEST_MODE_ENABLED" | "PRODUCTION_TEST_ALLOWED_EMAILS">,
  email: string,
): boolean {
  if (env.ENVIRONMENT !== "production" ||
      env.PRODUCTION_TEST_MODE_ENABLED !== "true") return true;
  return parseTestAllowedEmails(env.PRODUCTION_TEST_ALLOWED_EMAILS)
    ?.includes(email.trim().toLowerCase()) ?? false;
}

export function resolvePaymentEnvironmentPolicy(
  env: Pick<Env,
    "ENVIRONMENT" | "LOCAL_TEST_MODE" | "PAYMENT_MODE" | "PREVIEW_CUSTOMER_FLOW_ENABLED" |
    "PRODUCTION_TEST_MODE_ENABLED" | "PRODUCTION_TEST_ALLOWED_EMAILS" |
    "SEPAY_WEBHOOK_SECRET" | "SEPAY_BANK_CODE" | "SEPAY_BANK_ACCOUNT"
  >,
): PaymentEnvironmentPolicy {
  if (env.ENVIRONMENT === "production") {
    if (env.PAYMENT_MODE === "sepay-test" &&
        validProductionTestPaymentConfiguration({
          enabled: env.PRODUCTION_TEST_MODE_ENABLED,
          webhookSecret: env.SEPAY_WEBHOOK_SECRET,
          bankCode: env.SEPAY_BANK_CODE,
          bankAccount: env.SEPAY_BANK_ACCOUNT,
          allowedEmails: env.PRODUCTION_TEST_ALLOWED_EMAILS,
        })) {
      return {
        provider: "SEPAY",
        mode: "sepay-test",
        orderCreationEnabled: true,
        sepayWebhookEnabled: true,
        fulfillmentEnabled: true,
        testDataOnly: true,
      };
    }
    return {
      provider: "SEPAY",
      mode: null,
      orderCreationEnabled: false,
      sepayWebhookEnabled: false,
      fulfillmentEnabled: false,
      testDataOnly: false,
    };
  }
  if (env.ENVIRONMENT === "staging") {
    if (env.PREVIEW_CUSTOMER_FLOW_ENABLED === "true" && env.PAYMENT_MODE === "sepay-test") {
      return {
        provider: "SEPAY",
        mode: "sepay-test",
        orderCreationEnabled: true,
        sepayWebhookEnabled: true,
        fulfillmentEnabled: true,
        testDataOnly: true,
      };
    }
    if (env.PREVIEW_CUSTOMER_FLOW_ENABLED === "true" &&
        env.PAYMENT_MODE === "manual-bank-transfer") {
      return {
        provider: "MANUAL_BANK_TRANSFER",
        mode: "manual-bank-transfer",
        orderCreationEnabled: true,
        sepayWebhookEnabled: false,
        fulfillmentEnabled: true,
        testDataOnly: true,
      };
    }
    return {
      provider: "MOCK",
      mode: "mock",
      orderCreationEnabled: false,
      sepayWebhookEnabled: false,
      fulfillmentEnabled: false,
      testDataOnly: false,
    };
  }
  if (env.ENVIRONMENT !== "local") {
    return disabledPolicy;
  }
  if (env.LOCAL_TEST_MODE !== "true") {
    return { ...disabledPolicy, fulfillmentEnabled: true };
  }
  if (env.PAYMENT_MODE === "mock") {
    return {
      provider: "SEPAY",
      mode: "mock",
      orderCreationEnabled: true,
      sepayWebhookEnabled: true,
      fulfillmentEnabled: true,
      testDataOnly: true,
    };
  }
  if (env.PAYMENT_MODE === "sepay-test") {
    return {
      provider: "SEPAY",
      mode: "sepay-test",
      orderCreationEnabled: true,
      sepayWebhookEnabled: true,
      fulfillmentEnabled: true,
      testDataOnly: true,
    };
  }
  if (env.PAYMENT_MODE === "manual-bank-transfer") {
    return {
      provider: "MANUAL_BANK_TRANSFER",
      mode: "manual-bank-transfer",
      orderCreationEnabled: true,
      sepayWebhookEnabled: false,
      fulfillmentEnabled: true,
      testDataOnly: true,
    };
  }
  return { ...disabledPolicy, fulfillmentEnabled: true };
}
