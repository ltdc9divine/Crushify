import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type AddressInfo, type IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { createClient } from "@libsql/client";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  applyMigrations,
  type SqlMigration,
  verifyMigrationSchema,
} from "../src/database/migrations.ts";
import { TursoDatabaseAdapter } from "../src/database/turso.ts";
import { connectDatabaseFromEnvironment } from "../src/database/provider.ts";
import { CRUSHIFY_PRODUCTION_TURSO_HOSTNAME } from "../src/database/turso-identity.ts";
import type { Database, DatabaseStatement } from "../src/database.ts";
import type { Storage } from "../src/storage.ts";
import { MemoryStorageAdapter } from "../src/storage/mock.ts";
import { handleFulfillmentForOrder, recoverPendingFulfillments } from "../src/publications.ts";
import { normalizeNodeImage } from "../src/platform/node-image-normalizer.ts";
import {
  createVercelApiHandler,
  resolveVercelDatabaseConfiguration,
  validateVercelEnvironment,
  VERCEL_UPLOAD_MAX_BYTES,
} from "../src/platform/vercel.ts";
import nodeHandler, { readVercelRequestBody } from "../api/[...path].ts";
import { runDatabaseContract } from "./database-contract.mjs";
import { runPaymentContract } from "./payment-contract.mjs";

const productionTursoUrl = `libsql://${CRUSHIFY_PRODUCTION_TURSO_HOSTNAME}`;

function preflight(
  handler: (request: Request) => Promise<Response>,
  origin: string,
): Promise<Response> {
  return handler(new Request(`${origin}/api/v1/nonexistent`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "content-type",
    },
  }));
}

async function loadMigrations(): Promise<SqlMigration[]> {
  const directory = join(process.cwd(), "migrations");
  const files = (await readdir(directory)).filter((file) => file.toLowerCase().endsWith(".sql")).sort();
  return Promise.all(files.map(async (file) => {
    const match = file.match(/^(\d{4})_([a-z0-9_-]+)\.sql$/i);
    if (!match) throw new Error(`Invalid migration filename: ${file}`);
    return {
      version: Number(match[1]),
      name: match[2],
      sql: await readFile(join(directory, file), "utf8"),
    };
  }));
}

function pauseFirstFulfillmentClaim(database: Database): {
  database: Database;
  waitForClaim: Promise<void>;
  release: () => void;
} {
  let signalClaim!: () => void;
  let releaseClaim!: () => void;
  let paused = false;
  const waitForClaim = new Promise<void>((resolve) => {
    signalClaim = resolve;
  });
  const waitForRelease = new Promise<void>((resolve) => {
    releaseClaim = resolve;
  });
  const originalStatements = new WeakMap<DatabaseStatement, DatabaseStatement>();
  const wrapStatement = (statement: DatabaseStatement, sql: string): DatabaseStatement => {
    const wrapped: DatabaseStatement = {
      bind(...values) {
        return wrapStatement(statement.bind(...values), sql);
      },
      first<T = Record<string, unknown>>(columnName?: string) {
        return statement.first<T>(columnName);
      },
      all<T = Record<string, unknown>>() {
        return statement.all<T>();
      },
      async run<T = unknown>() {
        const result = await statement.run<T>();
        if (!paused && sql.startsWith("UPDATE fulfillment_jobs") &&
            sql.includes("SET status = 'PROCESSING'")) {
          paused = true;
          signalClaim();
          await waitForRelease;
        }
        return result;
      },
    };
    originalStatements.set(wrapped, statement);
    return wrapped;
  };
  return {
    database: {
      prepare(sql) {
        return wrapStatement(database.prepare(sql), sql);
      },
      batch(statements) {
        return database.batch(statements.map((statement) =>
          originalStatements.get(statement) ?? statement));
      },
    },
    waitForClaim,
    release: releaseClaim,
  };
}

function requestWithOrigin(path: string, origin: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("Origin", origin);
  return new Request(`https://crushify.test/api/v1${path}`, { ...init, headers });
}

describe("Vercel database environment selection", () => {
  const previewEnvironment = {
    DATABASE_PROVIDER: "turso",
    TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
    TURSO_STAGING_AUTH_TOKEN: "synthetic-staging-token",
    STORAGE_PROVIDER: "mock",
    ENVIRONMENT: "staging",
    VERCEL_ENV: "preview",
    VERCEL_URL: "preview-crushify.test",
  };

  it("selects only the dedicated staging Turso credentials for Preview", () => {
    assert.deepEqual(resolveVercelDatabaseConfiguration(previewEnvironment), {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: previewEnvironment.TURSO_STAGING_DATABASE_URL,
      TURSO_AUTH_TOKEN: previewEnvironment.TURSO_STAGING_AUTH_TOKEN,
    });
  });

  it("accepts the explicitly allowlisted regional Preview Turso hostname", () => {
    const url = "libsql://crushify-preview-crushify.aws-ap-southeast-1.turso.io";
    assert.deepEqual(resolveVercelDatabaseConfiguration({
      ...previewEnvironment,
      TURSO_STAGING_DATABASE_URL: url,
    }), {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: url,
      TURSO_AUTH_TOKEN: previewEnvironment.TURSO_STAGING_AUTH_TOKEN,
    });
  });

  it("continues accepting the existing staging Turso hostname pattern", () => {
    assert.notEqual(
      resolveVercelDatabaseConfiguration({
        ...previewEnvironment,
        TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-synthetic.turso.io",
      }),
      null,
    );
  });

  it("rejects the explicitly allowlisted Preview hostname in Production", () => {
    const production = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-production-token",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    };
    assert.equal(resolveVercelDatabaseConfiguration({
      ...production,
      TURSO_DATABASE_URL: "libsql://crushify-preview-crushify.aws-ap-southeast-1.turso.io",
    }), null);
  });

  it("accepts only a dedicated, allowlisted Production SePay TEST configuration", async () => {
    const productionTest = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-production-token",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      PRODUCTION_TEST_MODE_ENABLED: "true",
      PRODUCTION_TEST_ALLOWED_EMAILS: "owner@example.test",
      PRODUCTION_TEST_SEPAY_WEBHOOK_SECRET: "t".repeat(64),
      PRODUCTION_TEST_SEPAY_BANK_CODE: "MB",
      PRODUCTION_TEST_SEPAY_BANK_ACCOUNT: "1234567890",
    };
    assert.equal(validateVercelEnvironment(productionTest), null);
    assert.notEqual(validateVercelEnvironment({
      ...productionTest,
      PRODUCTION_TEST_SEPAY_WEBHOOK_SECRET: undefined,
    }), null);
    assert.notEqual(validateVercelEnvironment({
      ...productionTest,
      PRODUCTION_TEST_ALLOWED_EMAILS: "owner@example.test,owner@example.test",
    }), null);

    let databaseConnections = 0;
    const handler = createVercelApiHandler(productionTest, {
      async connectDatabase() {
        databaseConnections++;
        throw new Error("public catalog must not connect to a database");
      },
    });
    const response = await handler(new Request("https://crushify.test/api/v1/catalog"));
    assert.equal(response.status, 200);
    const catalog = await response.json() as { checkout_enabled: boolean; test_mode: boolean };
    assert.equal(catalog.checkout_enabled, true);
    assert.equal(catalog.test_mode, true);
    assert.equal(databaseConnections, 0);
  });

  it("rejects a Production hostname in Preview", () => {
    assert.equal(resolveVercelDatabaseConfiguration({
      ...previewEnvironment,
      TURSO_STAGING_DATABASE_URL: productionTursoUrl,
    }), null);
  });

  it("rejects spoofed, malformed, and unlisted regional Preview hostnames", () => {
    for (const hostname of [
      "crushify-preview-crushify.aws-ap-southeast-1.turso.io.evil",
      "crushify-preview-other.aws-ap-southeast-1.turso.io",
      "crushify-preview-crushify.aws-us-east-1.turso.io",
      "crushify-preview-crushify.aws-ap-southeast-1-extra.turso.io",
      "crushify-preview-crushify.aws-ap-southeast-1.example",
    ]) {
      assert.equal(resolveVercelDatabaseConfiguration({
        ...previewEnvironment,
        TURSO_STAGING_DATABASE_URL: `libsql://${hostname}`,
      }), null, `unexpected hostname accepted: ${hostname}`);
    }
  });

  describe("Vercel Preview customer-flow configuration", () => {
    const enabledPreview = {
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-staging-token",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_STAGING_CLOUD_NAME: "crushify-preview-test",
      CLOUDINARY_STAGING_API_KEY: "synthetic-preview-key",
      CLOUDINARY_STAGING_API_SECRET: "synthetic-preview-secret",
      CLOUDINARY_PRODUCTION_CLOUD_NAME: "crushify-production-test",
      PREVIEW_CUSTOMER_FLOW_ENABLED: "true",
      PREVIEW_ASSET_UPLOADS_ENABLED: "true",
      PREVIEW_AUTH_ALLOWED_EMAILS: "qa@example.test",
      PREVIEW_MAIL_PROVIDER: "resend",
      PREVIEW_MAIL_API_KEY: "synthetic-preview-resend-key",
      PREVIEW_MAIL_FROM_EMAIL: "Crushify Preview <noreply@preview.example.test>",
      PREVIEW_PAYMENT_MODE: "sepay-test",
      PREVIEW_SEPAY_WEBHOOK_SECRET: "a".repeat(64),
      PREVIEW_SEPAY_BANK_CODE: "MB",
      PREVIEW_SEPAY_BANK_ACCOUNT: "1234567890",
      STAGING_LIFECYCLE_SECRET: "b".repeat(64),
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview-crushify.test",
      VERCEL_BRANCH_URL: "preview-guest-mode.crushify.test",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    };

    it("accepts only a complete Preview-scoped customer flow with a separate Cloudinary cloud", () => {
      assert.equal(validateVercelEnvironment(enabledPreview), null);
      assert.deepEqual(resolveVercelDatabaseConfiguration(enabledPreview), {
        DATABASE_PROVIDER: "turso",
        TURSO_DATABASE_URL: enabledPreview.TURSO_STAGING_DATABASE_URL,
        TURSO_AUTH_TOKEN: enabledPreview.TURSO_STAGING_AUTH_TOKEN,
      });

      for (const override of [
        { TURSO_DATABASE_URL: productionTursoUrl },
        { MAIL_API_KEY: "synthetic-production-mail-key" },
        { PAYMENT_MODE: "sepay-test" },
        { PREVIEW_AUTH_ALLOWED_EMAILS: "" },
        { PREVIEW_SEPAY_BANK_ACCOUNT: "invalid" },
        { CLOUDINARY_STAGING_CLOUD_NAME: enabledPreview.CLOUDINARY_PRODUCTION_CLOUD_NAME },
        { PREVIEW_CUSTOMER_FLOW_ENABLED: "false" },
        { VERCEL_BRANCH_URL: undefined },
        { PREVIEW_EMAIL_SINK: "discard" },
        {
          PREVIEW_MAIL_PROVIDER: undefined,
          PREVIEW_MAIL_API_KEY: undefined,
          PREVIEW_MAIL_FROM_EMAIL: undefined,
        },
        { STAGING_LIFECYCLE_SECRET: undefined },
      ]) {
        assert.notEqual(validateVercelEnvironment({ ...enabledPreview, ...override }), null);
      }
    });

    it("allows customer flow without storage when Preview uploads are off", () => {
      const customerOnly = {
        ...enabledPreview,
        PREVIEW_ASSET_UPLOADS_ENABLED: "false",
        STORAGE_PROVIDER: undefined,
        CLOUDINARY_STAGING_CLOUD_NAME: undefined,
        CLOUDINARY_STAGING_API_KEY: undefined,
        CLOUDINARY_STAGING_API_SECRET: undefined,
        CLOUDINARY_PRODUCTION_CLOUD_NAME: undefined,
      };
      assert.equal(validateVercelEnvironment(customerOnly), null);
      assert.equal(validateVercelEnvironment({
        ...customerOnly,
        PREVIEW_ASSET_UPLOADS_ENABLED: undefined,
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...customerOnly,
        PREVIEW_ASSET_UPLOADS_ENABLED: "enabled",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...customerOnly,
        PREVIEW_ASSET_UPLOADS_ENABLED: "true",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...enabledPreview,
        PREVIEW_ASSET_UPLOADS_ENABLED: "true",
        CLOUDINARY_STAGING_API_KEY: undefined,
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...enabledPreview,
        CLOUDINARY_PRODUCTION_CLOUD_NAME: undefined,
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...enabledPreview,
        STORAGE_PROVIDER: "r2",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...enabledPreview,
        PREVIEW_CUSTOMER_FLOW_ENABLED: undefined,
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...customerOnly,
        PREVIEW_ASSET_UPLOADS_ENABLED: "true",
        STORAGE_PROVIDER: "cloudinary",
        CLOUDINARY_STAGING_CLOUD_NAME: "crushify-preview-test",
        CLOUDINARY_STAGING_API_KEY: "synthetic-preview-key",
        CLOUDINARY_STAGING_API_SECRET: "synthetic-preview-secret",
        CLOUDINARY_PRODUCTION_CLOUD_NAME: "crushify-preview-test",
      }), null);
    });

    it("requires customer-flow requests to use the stable branch origin", async () => {
      const handler = createVercelApiHandler(enabledPreview);
      const response = await handler(new Request(
        "https://preview-crushify.test/api/v1/health/live",
      ));

      assert.equal(response.status, 403);
      assert.equal((await response.json() as { error: { code: string } }).error.code,
        "ORIGIN_REJECTED");
    });

    it("accepts a separately configured manual transfer mode only in opted-in Preview", () => {
      const manualPreview = {
        ...enabledPreview,
        PREVIEW_PAYMENT_MODE: "manual-bank-transfer",
        PREVIEW_SEPAY_WEBHOOK_SECRET: undefined,
        PREVIEW_SEPAY_BANK_CODE: undefined,
        PREVIEW_SEPAY_BANK_ACCOUNT: undefined,
        PREVIEW_SEPAY_ACCOUNT_NAME: undefined,
        PREVIEW_MANUAL_BANK_CODE: "MB",
        PREVIEW_MANUAL_BANK_ACCOUNT: "1234567890",
        PREVIEW_MANUAL_ACCOUNT_NAME: "Crushify Preview",
      };
      assert.equal(validateVercelEnvironment(manualPreview), null);
      assert.notEqual(validateVercelEnvironment({
        ...manualPreview,
        PREVIEW_MANUAL_BANK_ACCOUNT: "invalid",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...manualPreview,
        PREVIEW_SEPAY_WEBHOOK_SECRET: "a".repeat(64),
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...manualPreview,
        VERCEL_ENV: "production",
        ENVIRONMENT: "production",
        VERCEL_URL: undefined,
        VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      }), null);
    });

    it("serves the public catalog without provider connections and gates checkout on database configuration", async () => {
      const manualPreview = {
        ...enabledPreview,
        DATABASE_PROVIDER: undefined,
        TURSO_STAGING_DATABASE_URL: undefined,
        TURSO_STAGING_AUTH_TOKEN: undefined,
        STORAGE_PROVIDER: undefined,
        CLOUDINARY_STAGING_CLOUD_NAME: undefined,
        CLOUDINARY_STAGING_API_KEY: undefined,
        CLOUDINARY_STAGING_API_SECRET: undefined,
        CLOUDINARY_PRODUCTION_CLOUD_NAME: undefined,
        PREVIEW_ASSET_UPLOADS_ENABLED: "false",
        PREVIEW_PAYMENT_MODE: "manual-bank-transfer",
        PREVIEW_SEPAY_WEBHOOK_SECRET: undefined,
        PREVIEW_SEPAY_BANK_CODE: undefined,
        PREVIEW_SEPAY_BANK_ACCOUNT: undefined,
        PREVIEW_SEPAY_ACCOUNT_NAME: undefined,
        PREVIEW_MANUAL_BANK_CODE: "MB",
        PREVIEW_MANUAL_BANK_ACCOUNT: "1234567890",
        PREVIEW_MANUAL_ACCOUNT_NAME: "Crushify Preview",
      };
      let databaseConnections = 0;
      let storageCreations = 0;
      const handler = createVercelApiHandler(manualPreview, {
        async connectDatabase() {
          databaseConnections++;
          throw new Error("public catalog must not connect to the database");
        },
        createCloudinaryStorage() {
          storageCreations++;
          throw new Error("public catalog must not create storage");
        },
      });
      const response = await handler(new Request(
        "https://preview-guest-mode.crushify.test/api/v1/catalog",
      ));
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { checkout_enabled: boolean }).checkout_enabled, false);
      assert.equal(databaseConnections, 0);
      assert.equal(storageCreations, 0);

      const configuredPreviewHandler = createVercelApiHandler(enabledPreview, {
        async connectDatabase() {
          databaseConnections++;
          throw new Error("public catalog must not connect to the database");
        },
        createCloudinaryStorage() {
          storageCreations++;
          throw new Error("public catalog must not create storage");
        },
      });
      const configuredPreviewResponse = await configuredPreviewHandler(new Request(
        "https://preview-guest-mode.crushify.test/api/v1/catalog",
      ));
      assert.equal(configuredPreviewResponse.status, 200);
      assert.equal(
        (await configuredPreviewResponse.json() as { checkout_enabled: boolean }).checkout_enabled,
        true,
      );
      assert.equal(databaseConnections, 0);
      assert.equal(storageCreations, 0);

      const productionHandler = createVercelApiHandler({
        VERCEL_ENV: "production",
        ENVIRONMENT: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
        DATABASE_PROVIDER: "turso",
        TURSO_DATABASE_URL: productionTursoUrl,
        TURSO_AUTH_TOKEN: "synthetic-production-token",
      }, {
        async connectDatabase() {
          databaseConnections++;
          throw new Error("public catalog must not connect to the database");
        },
        createCloudinaryStorage() {
          storageCreations++;
          throw new Error("public catalog must not create storage");
        },
      });
      const productionResponse = await productionHandler(new Request(
        "https://crushify.test/api/v1/catalog",
      ));
      assert.equal(productionResponse.status, 200);
      assert.equal((await productionResponse.json() as { checkout_enabled: boolean }).checkout_enabled, false);
      assert.equal(databaseConnections, 0);
      assert.equal(storageCreations, 0);
      assert.equal(resolveVercelDatabaseConfiguration({
        VERCEL_ENV: "production",
        ENVIRONMENT: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
        DATABASE_PROVIDER: "turso",
        TURSO_DATABASE_URL: productionTursoUrl,
        TURSO_AUTH_TOKEN: "synthetic-production-token",
      })?.TURSO_DATABASE_URL, productionTursoUrl);
    });

    it("accepts a complete dedicated Preview Resend mode and rejects incomplete or cross-scoped mail", () => {
      const dedicatedMail = {
        ...enabledPreview,
        PREVIEW_EMAIL_SINK: undefined,
        PREVIEW_MAIL_PROVIDER: "resend",
        PREVIEW_MAIL_API_KEY: "synthetic-preview-resend-key",
        PREVIEW_MAIL_FROM_EMAIL: "Crushify Preview <noreply@preview.example.test>",
      };
      assert.equal(validateVercelEnvironment(dedicatedMail), null);
      assert.notEqual(validateVercelEnvironment({
        ...dedicatedMail,
        PREVIEW_MAIL_PROVIDER: "unsupported",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...dedicatedMail,
        PREVIEW_MAIL_API_KEY: undefined,
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...dedicatedMail,
        PREVIEW_MAIL_FROM_EMAIL: "not-an-email",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...dedicatedMail,
        PREVIEW_EMAIL_SINK: "discard",
      }), null, "discard and delivery modes cannot be configured together");
      assert.equal(validateVercelEnvironment({
        ...enabledPreview,
        PREVIEW_EMAIL_SINK: undefined,
      }), null, "Preview customer flow requires the deliverable Resend mode");
      assert.notEqual(validateVercelEnvironment({
        ...dedicatedMail,
        VERCEL_ENV: "production",
        ENVIRONMENT: "production",
        VERCEL_URL: "crushify.test",
        PREVIEW_EMAIL_SINK: undefined,
      }), null, "Production must reject Preview-specific credentials");
    });

    it("scopes API reconciliation configuration to Preview Sandbox only", () => {
      const reconciliation = {
        ...enabledPreview,
        PREVIEW_SEPAY_RECONCILIATION_ENABLED: "true",
        PREVIEW_SEPAY_API_TOKEN: "a".repeat(64),
        PREVIEW_SEPAY_API_BANK_ACCOUNT_ID: "f9e8d7c6-b5a4-3210-fedc-ba0987654321",
        PREVIEW_SEPAY_RECONCILIATION_SECRET: "c".repeat(64),
        PREVIEW_SEPAY_RECONCILIATION_START_AT: new Date().toISOString(),
      };
      assert.equal(validateVercelEnvironment(reconciliation), null);
      for (const key of [
        "PREVIEW_SEPAY_RECONCILIATION_ENABLED",
        "PREVIEW_SEPAY_API_TOKEN",
        "PREVIEW_SEPAY_API_BANK_ACCOUNT_ID",
        "PREVIEW_SEPAY_RECONCILIATION_SECRET",
        "PREVIEW_SEPAY_RECONCILIATION_START_AT",
      ]) {
        const incomplete = { ...reconciliation, [key]: undefined };
        assert.notEqual(validateVercelEnvironment(incomplete), null, key);
      }
      assert.notEqual(validateVercelEnvironment({
        ...reconciliation,
        PREVIEW_SEPAY_API_TOKEN: "invalid",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...reconciliation,
        ENVIRONMENT: "production",
        VERCEL_ENV: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...reconciliation,
        VERCEL_ENV: "development",
        ENVIRONMENT: "local",
      }), null);
      assert.notEqual(validateVercelEnvironment({
        ...enabledPreview,
        SEPAY_API_BASE_URL: "https://attacker.example",
      }), null);
    });
  });

  it("fails closed for missing, conflicting, malformed, or Production Preview credentials", () => {
    for (const override of [
      { TURSO_STAGING_DATABASE_URL: undefined },
      { TURSO_STAGING_AUTH_TOKEN: undefined },
      {
        TURSO_STAGING_DATABASE_URL: undefined,
        TURSO_STAGING_AUTH_TOKEN: undefined,
        TURSO_DATABASE_URL: productionTursoUrl,
        TURSO_AUTH_TOKEN: "synthetic-production-token",
      },
      {
        TURSO_DATABASE_URL: productionTursoUrl,
        TURSO_AUTH_TOKEN: "synthetic-production-token",
      },
      { TURSO_STAGING_DATABASE_URL: "not-a-turso-url" },
      { ENVIRONMENT: "production" },
      { DATABASE_PROVIDER: "d1" },
    ]) {
      assert.equal(
        resolveVercelDatabaseConfiguration({ ...previewEnvironment, ...override }),
        null,
      );
    }
  });

  it("requires the exact Production Turso hostname and rejects other identities", () => {
    assert.equal(
      CRUSHIFY_PRODUCTION_TURSO_HOSTNAME,
      "crushify-production-ltdc9divine.aws-ap-southeast-1.turso.io",
    );
    const production = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-production-token",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    };
    assert.notEqual(validateVercelEnvironment({
      ...production,
      DATABASE_PROVIDER: "turso",
      APP_ORIGIN: "https://crushify.test",
      PREVIEW_ASSET_UPLOADS_ENABLED: "false",
    }), null);
    assert.deepEqual(resolveVercelDatabaseConfiguration(production), {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: production.TURSO_DATABASE_URL,
      TURSO_AUTH_TOKEN: production.TURSO_AUTH_TOKEN,
    });
    assert.equal(resolveVercelDatabaseConfiguration({
      ...production,
      TURSO_DATABASE_URL: undefined,
    }), null);
    for (const hostname of [
      "crushify-staging-test-org.turso.io",
      "crushify-preview-crushify.aws-ap-southeast-1.turso.io",
      "crushify-production-other-org.turso.io",
      "other-database.turso.io",
    ]) {
      assert.equal(resolveVercelDatabaseConfiguration({
        ...production,
        TURSO_DATABASE_URL: `libsql://${hostname}`,
      }), null, `unexpected Production hostname accepted: ${hostname}`);
    }
  });

  it("fails closed before opening a non-canonical Production database", async () => {
    let connections = 0;
    const handler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "libsql://crushify-production-other-org.turso.io",
      TURSO_AUTH_TOKEN: "synthetic-production-token",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, {
      async connectDatabase() {
        connections++;
        throw new Error("Unpinned Production database must not be opened");
      },
    });

    const response = await handler(new Request("https://crushify.test/api/v1/nonexistent"));
    assert.equal(response.status, 500);
    assert.equal((await response.json() as { error: { code: string } }).error.code,
      "DATABASE_CONFIGURATION_ERROR");
    assert.equal(connections, 0);
  });

  it("keeps local Vercel development on an explicit file database", () => {
    const local = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "file:.local/test.db",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "local",
      VERCEL_ENV: "development",
    };
    assert.deepEqual(resolveVercelDatabaseConfiguration(local), {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: local.TURSO_DATABASE_URL,
      TURSO_AUTH_TOKEN: undefined,
    });
    assert.equal(resolveVercelDatabaseConfiguration({
      ...local,
      TURSO_DATABASE_URL: undefined,
    }), null);
    assert.equal(resolveVercelDatabaseConfiguration({
      ...local,
      TURSO_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-staging-token",
    }), null);
    assert.equal(resolveVercelDatabaseConfiguration({
      ...local,
      TURSO_DATABASE_URL: "file://remote-host/.local/test.db",
    }), null);
    assert.equal(resolveVercelDatabaseConfiguration({
      ...local,
      TURSO_DATABASE_URL: "file:.local/test.db?mode=ro",
    }), null);
    assert.equal(resolveVercelDatabaseConfiguration({
      ...local,
      VERCEL_ENV: "unknown",
    }), null);
  });
});

describe("Vercel API runtime adapter", () => {
  it("protects the Preview-only reconciliation trigger and keeps execution observation-only", async () => {
    const secret = "c".repeat(64);
    const token = "a".repeat(64);
    const environment = {
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-staging-token",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview-crushify.test",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      PREVIEW_SEPAY_RECONCILIATION_ENABLED: "true",
      PREVIEW_SEPAY_API_TOKEN: token,
      PREVIEW_SEPAY_API_BANK_ACCOUNT_ID: "f9e8d7c6-b5a4-3210-fedc-ba0987654321",
      PREVIEW_SEPAY_RECONCILIATION_SECRET: secret,
      PREVIEW_SEPAY_RECONCILIATION_START_AT:
        new Date(Date.now() - 60_000).toISOString(),
    };
    const databaseClient = createClient({ url: "file::memory:", intMode: "number" });
    const migrations = await loadMigrations();
    await applyMigrations(databaseClient, migrations);
    const database = new TursoDatabaseAdapter(databaseClient);
    let databaseConnections = 0;
    let providerRequests = 0;
    let denseMode = false;
    let inconsistentMode = false;
    const denseTransactions = Array.from({ length: 401 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
      bank_account_id: environment.PREVIEW_SEPAY_API_BANK_ACCOUNT_ID,
      transaction_date: new Date(Date.parse("2026-01-01T10:00:00.000Z") + index * 1000)
        .toISOString(),
      transfer_type: "in",
      amount_in: 50_000,
      amount_out: 0,
      reference_number: `synthetic-${index}`,
      code: null,
      webhook_success: null,
    }));
    const handler = createVercelApiHandler(environment, {
      async connectDatabase() {
        databaseConnections++;
        return { database, close: () => undefined };
      },
      async sepayFetch(input, init) {
        providerRequests++;
        const url = new URL(String(input));
        assert.equal(url.origin, "https://userapi-sandbox.sepay.vn");
        assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${token}`);
        assert.equal(init?.redirect, "error");
        if (inconsistentMode) {
          const page = Number(url.searchParams.get("page"));
          return Response.json({
            status: "success",
            data: denseTransactions.slice(0, 100),
            meta: { pagination: {
              total: 401,
              per_page: 100,
              current_page: page,
              last_page: 5,
              has_more: page < 5,
            } },
          });
        }
        if (denseMode) {
          const page = Number(url.searchParams.get("page"));
          const records = denseTransactions.slice((page - 1) * 100, page * 100);
          return Response.json({
            status: "success",
            data: records,
            meta: { pagination: {
              total: denseTransactions.length,
              per_page: 100,
              current_page: page,
              last_page: 5,
              has_more: page < 5,
            } },
          });
        }
        return Response.json({
          status: "success",
          data: [],
          meta: { pagination: {
            total: 0,
            per_page: 100,
            current_page: 1,
            last_page: 0,
            has_more: false,
          } },
        });
      },
    });
    const trigger = (authorization?: string, path = "/api/ops/staging/sepay-reconciliation") =>
      new Request(`https://preview-crushify.test${path}`, {
        method: "POST",
        headers: authorization ? { Authorization: authorization } : {},
      });

    try {
      const missingAuth = await handler(trigger());
      assert.equal(missingAuth.status, 401);
      const wrongAuth = await handler(trigger(`Bearer ${"d".repeat(64)}`));
      assert.equal(wrongAuth.status, 401);
      const parameterized = await handler(trigger(
        `Bearer ${secret}`,
        "/api/ops/staging/sepay-reconciliation?scan_key=unsafe",
      ));
      assert.equal(parameterized.status, 400);
      assert.equal(databaseConnections, 0);
      assert.equal(providerRequests, 0);

      const completed = await handler(trigger(`Bearer ${secret}`));
      assert.equal(completed.status, 200);
      const completion = await completed.json() as {
        status: string;
        pages: number;
        observations: number;
        scanned_from: string;
        scanned_through: string;
      };
      assert.equal(completion.status, "completed");
      assert.equal(completion.pages, 1);
      assert.equal(completion.observations, 0);
      assert.equal(
        Date.parse(completion.scanned_from),
        Math.floor(Date.parse(environment.PREVIEW_SEPAY_RECONCILIATION_START_AT) / 1000) * 1000,
      );
      assert.equal((await database.prepare(
        `SELECT window_end FROM sepay_api_reconciliation_cursors
         WHERE scan_key = ? AND scan_mode = 'DATE_WINDOW'`,
      ).bind(`preview-sepay-api-v2:${environment.PREVIEW_SEPAY_API_BANK_ACCOUNT_ID}`)
        .first<{ window_end: string }>())?.window_end, completion.scanned_through);
      assert.equal(providerRequests, 1);
      assert.equal((await database.prepare(
        "SELECT COUNT(*) AS count FROM payment_settlement_evidence",
      ).first<{ count: number }>())?.count, 0);
      assert.equal((await database.prepare(
        "SELECT COUNT(*) AS count FROM sepay_api_observations",
      ).first<{ count: number }>())?.count, 0);

      denseMode = true;
      const partial = await handler(trigger(`Bearer ${secret}`));
      assert.equal(partial.status, 206);
      const partialBody = await partial.json() as {
        status: string;
        pages: number;
        observations: number;
        continuation_page: number;
        last_page: number;
        total_records: number;
        remaining_pages: number;
        scanned_from: string;
        scanned_through: string;
      };
      assert.deepEqual({
        status: partialBody.status,
        pages: partialBody.pages,
        observations: partialBody.observations,
        continuation_page: partialBody.continuation_page,
        last_page: partialBody.last_page,
        total_records: partialBody.total_records,
        remaining_pages: partialBody.remaining_pages,
      }, {
        status: "partial",
        pages: 4,
        observations: 400,
        continuation_page: 5,
        last_page: 5,
        total_records: 401,
        remaining_pages: 1,
      });
      assert.ok(Number.isFinite(Date.parse(partialBody.scanned_from)));
      assert.ok(Number.isFinite(Date.parse(partialBody.scanned_through)));
      const continued = await handler(trigger(`Bearer ${secret}`));
      assert.equal(continued.status, 200);
      assert.equal((await continued.json() as { status: string }).status, "completed");
      assert.equal((await database.prepare(
        "SELECT COUNT(*) AS count FROM sepay_api_observations",
      ).first<{ count: number }>())?.count, 401);
      assert.equal((await database.prepare(
        "SELECT COUNT(*) AS count FROM payment_settlement_evidence",
      ).first<{ count: number }>())?.count, 0);

      environment.PREVIEW_SEPAY_RECONCILIATION_START_AT =
        new Date(Date.now() - 60 * 24 * 60 * 60_000).toISOString();
      inconsistentMode = true;
      const stalled = await handler(trigger(`Bearer ${secret}`));
      assert.equal(stalled.status, 503);
      assert.deepEqual(await stalled.json(), {
        status: "failed",
        error_code: "PAGINATION_INCONSISTENT",
        failure_class: "cursor_stalled",
      });
      assert.equal((await database.prepare(
        `SELECT pending_next_page FROM sepay_api_reconciliation_cursors
         WHERE scan_key = ? AND scan_mode = 'DATE_WINDOW'`,
      ).bind(`preview-sepay-api-v2:${environment.PREVIEW_SEPAY_API_BANK_ACCOUNT_ID}`)
        .first<{ pending_next_page: number }>())?.pending_next_page, 2);

      const productionHandler = createVercelApiHandler({
        ...environment,
        ENVIRONMENT: "production",
        VERCEL_ENV: "production",
      });
      assert.equal((await productionHandler(trigger(`Bearer ${secret}`))).status, 404);
    } finally {
      databaseClient.close();
    }
  });

  it("enables mock settlement only for explicit local SQLite and mock storage", async () => {
    const unusedDatabase: Database = {
      prepare() {
        throw new Error("Database must not be accessed by this guard test");
      },
      async batch() {
        throw new Error("Database must not be accessed by this guard test");
      },
    };
    const dependencies = {
      async connectDatabase() {
        return { database: unusedDatabase, close: () => undefined };
      },
      createMockStorage: () => new MemoryStorageAdapter(),
      createCloudinaryStorage: () => new MemoryStorageAdapter(),
    };
    const secret = randomBytes(32).toString("hex");
    const webhook = () => new Request("https://crushify.test/api/v1/payments/sepay/webhook", {
      method: "POST",
      headers: { Origin: "https://crushify.test", "Content-Type": "application/json" },
      body: "{}",
    });
    const local = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "file:.local/mock-settlement.db",
      STORAGE_PROVIDER: "mock",
      LOCAL_TEST_MODE: "true",
      ENVIRONMENT: "local",
      PAYMENT_MODE: "mock",
      SEPAY_WEBHOOK_SECRET: secret,
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "development",
    };

    const enabled = createVercelApiHandler(local, dependencies);
    const enabledResponse = await enabled(webhook());
    assert.equal(enabledResponse.status, 401, "a correctly configured local mock runtime reaches signature verification");
    assert.equal((await enabledResponse.json() as { error: { code: string } }).error.code,
      "INVALID_WEBHOOK_SIGNATURE");

    const remoteDatabase = createVercelApiHandler({
      ...local,
      TURSO_DATABASE_URL: "libsql://crushify-staging.invalid",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
    }, dependencies);
    const remoteResponse = await remoteDatabase(webhook());
    assert.equal(remoteResponse.status, 500);
    assert.equal((await remoteResponse.json() as { error: { code: string } }).error.code,
      "DATABASE_CONFIGURATION_ERROR");

    const cloudStorage = createVercelApiHandler({
      ...local,
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "hgtcizux",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
    }, dependencies);
    const cloudStorageResponse = await cloudStorage(webhook());
    assert.equal(cloudStorageResponse.status, 500);
    assert.equal((await cloudStorageResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const preview = createVercelApiHandler({
      ...local,
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "mock",
      TURSO_DATABASE_URL: undefined,
      PAYMENT_MODE: undefined,
      SEPAY_WEBHOOK_SECRET: undefined,
      SEPAY_BANK_CODE: undefined,
      SEPAY_BANK_ACCOUNT: undefined,
      SEPAY_ACCOUNT_NAME: undefined,
      LOCAL_TEST_MODE: undefined,
      LOCAL_TEST_CATALOG_OVERRIDE: undefined,
      LOCAL_TEST_PRICING_POLICY: undefined,
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "crushify.test",
    }, dependencies);
    const previewResponse = await preview(webhook());
    assert.equal(previewResponse.status, 503);
    assert.equal((await previewResponse.json() as { error: { code: string } }).error.code,
      "MOCK_SETTLEMENT_UNAVAILABLE");

    const production = createVercelApiHandler({
      ...local,
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      LOCAL_TEST_MODE: undefined,
      LOCAL_TEST_CATALOG_OVERRIDE: undefined,
      PAYMENT_MODE: undefined,
      SEPAY_WEBHOOK_SECRET: undefined,
      SEPAY_BANK_CODE: undefined,
      SEPAY_BANK_ACCOUNT: undefined,
      SEPAY_ACCOUNT_NAME: undefined,
    }, dependencies);
    const productionResponse = await production(webhook());
    assert.equal(productionResponse.status, 503);
    assert.equal((await productionResponse.json() as { error: { code: string } }).error.code,
      "PAYMENTS_DISABLED");

    const nonLocal = createVercelApiHandler({
      ...local,
      ENVIRONMENT: "staging",
    }, dependencies);
    const nonLocalResponse = await nonLocal(webhook());
    assert.equal(nonLocalResponse.status, 500);
    assert.equal((await nonLocalResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const stagingInProduction = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "libsql://crushify-staging.example.turso.io",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "hgtcizux",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      ENVIRONMENT: "staging",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, dependencies);
    const stagingInProductionResponse = await stagingInProduction(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(stagingInProductionResponse.status, 500);
    assert.equal((await stagingInProductionResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const implicitPreviewEnvironment = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "https://production.invalid",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      APP_ORIGIN: "https://preview.crushify.test",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, dependencies);
    const implicitPreviewResponse = await implicitPreviewEnvironment(
      new Request("https://preview.crushify.test/api/v1/customers/me"),
    );
    assert.equal(implicitPreviewResponse.status, 500);
    assert.equal((await implicitPreviewResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const productionDatabaseInPreview = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: productionTursoUrl,
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "staging",
      APP_ORIGIN: "https://preview.crushify.test",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, dependencies);
    const productionDatabasePreviewResponse = await productionDatabaseInPreview(
      new Request("https://preview.crushify.test/api/v1/customers/me"),
    );
    assert.equal(productionDatabasePreviewResponse.status, 500);
    assert.equal((await productionDatabasePreviewResponse.json() as { error: { code: string } }).error.code,
      "DATABASE_CONFIGURATION_ERROR");

    const genericCredentialsInPreview = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "libsql://crushify-staging.turso.io",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "crushify-staging-free",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      APP_ORIGIN: "https://preview.crushify.test",
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, dependencies);
    const genericCredentialsResponse = await genericCredentialsInPreview(
      new Request("https://preview.crushify.test/api/v1/customers/me"),
    );
    assert.equal(genericCredentialsResponse.status, 500);
    assert.equal((await genericCredentialsResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const genericCloudinaryCredentialsInPreview = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "crushify-staging-free",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      APP_ORIGIN: "https://preview.crushify.test",
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, dependencies);
    const genericCloudinaryResponse = await genericCloudinaryCredentialsInPreview(
      new Request("https://preview.crushify.test/api/v1/customers/me"),
    );
    assert.equal(genericCloudinaryResponse.status, 500);
    assert.equal((await genericCloudinaryResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR");

    const productionWithStagingCredentials = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "https://production.invalid",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      CLOUDINARY_STAGING_CLOUD_NAME: "separate-staging-cloud",
      CLOUDINARY_STAGING_API_KEY: "synthetic-test-only",
      CLOUDINARY_STAGING_API_SECRET: "synthetic-test-only",
      CLOUDINARY_PRODUCTION_CLOUD_NAME: "crushify-production-cloud",
      ENVIRONMENT: "production",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, dependencies);
    const productionWithStagingCredentialsResponse = await productionWithStagingCredentials(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(productionWithStagingCredentialsResponse.status, 500);
    assert.equal(
      (await productionWithStagingCredentialsResponse.json() as { error: { code: string } }).error.code,
      "RUNTIME_CONFIGURATION_ERROR",
    );

    const productionCloudInPreview = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_STAGING_CLOUD_NAME: "hgtcizux",
      CLOUDINARY_STAGING_API_KEY: "synthetic-test-only",
      CLOUDINARY_STAGING_API_SECRET: "synthetic-test-only",
      CLOUDINARY_PRODUCTION_CLOUD_NAME: "crushify-production-cloud",
      ENVIRONMENT: "staging",
      APP_ORIGIN: "https://preview.crushify.test",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, dependencies);
    const productionCloudPreviewResponse = await productionCloudInPreview(
      new Request("https://preview.crushify.test/api/v1/customers/me"),
    );
    assert.equal(productionCloudPreviewResponse.status, 500);
    assert.equal((await productionCloudPreviewResponse.json() as { error: { code: string } }).error.code,
      "STORAGE_ISOLATION_ERROR");

    const stagingDatabaseInProduction = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "libsql://crushify-staging-example.turso.io",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      ENVIRONMENT: "production",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, dependencies);
    const stagingDatabaseResponse = await stagingDatabaseInProduction(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(stagingDatabaseResponse.status, 500);
    assert.equal((await stagingDatabaseResponse.json() as { error: { code: string } }).error.code,
      "DATABASE_CONFIGURATION_ERROR");

    const stagingCloudInProduction = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "hgtcizux",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      ENVIRONMENT: "production",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, {
      async connectDatabase() {
        throw new Error("Synthetic database connection failure");
      },
      createMockStorage: () => new MemoryStorageAdapter(),
    });
    const stagingCloudResponse = await stagingCloudInProduction(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(stagingCloudResponse.status, 503);
    assert.equal((await stagingCloudResponse.json() as { error: { code: string } }).error.code,
      "DEPENDENCY_UNAVAILABLE");

    const stagingCronInProduction = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "libsql://crushify-staging-example.turso.io",
      TURSO_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "hgtcizux",
      CLOUDINARY_API_KEY: "synthetic-test-only",
      CLOUDINARY_API_SECRET: "synthetic-test-only",
      ENVIRONMENT: "staging",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      CRON_SECRET: "synthetic-cron-secret-with-sufficient-length",
    }, dependencies);
    const stagingCronResponse = await stagingCronInProduction(
      new Request("https://crushify.test/api/cron/publication-lifecycle", {
        headers: { Authorization: "Bearer synthetic-cron-secret-with-sufficient-length" },
      }),
    );
    assert.equal(stagingCronResponse.status, 404);

    const noPrivilegedRoute = createVercelApiHandler(local, dependencies);
    const absentRoute = await noPrivilegedRoute(
      new Request("https://crushify.test/api/v1/payments/mock/settle"),
    );
    assert.equal(absentRoute.status, 404);
  });

  it("fails Preview media operations closed without initializing ephemeral storage", async () => {
    let mockStorageCreated = false;
    let cloudinaryStorageCreated = false;
    let databaseOperations = 0;
    const database: Database = {
      prepare() {
        databaseOperations++;
        throw new Error("Preview media operations must not access the database");
      },
      async batch() {
        databaseOperations++;
        throw new Error("Preview media operations must not access the database");
      },
    };
    const handler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-test-only",
      STORAGE_PROVIDER: "mock",
      ENVIRONMENT: "staging",
      PREVIEW_EMAIL_SINK: "discard",
      APP_ORIGIN: "https://preview.crushify.test",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview.crushify.test",
    }, {
      async connectDatabase() {
        return { database, close: () => undefined };
      },
      createMockStorage() {
        mockStorageCreated = true;
        return new MemoryStorageAdapter();
      },
      createCloudinaryStorage() {
        cloudinaryStorageCreated = true;
        throw new Error("Preview must not initialize Cloudinary");
      },
    });

    const response = await handler(
      new Request("https://preview.crushify.test/api/v1/nonexistent"),
    );
    assert.equal(response.status, 404);

    const upload = await handler(new Request(
      "https://preview.crushify.test/api/v1/assets/upload-url",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          design_id: "00000000-0000-4000-8000-000000000001",
          media_type: "image/png",
          size: 3,
        }),
      },
    ));
    assert.equal(upload.status, 503);
    assert.equal(
      (await upload.json() as { error: { code: string } }).error.code,
      "AUTH_UNAVAILABLE",
    );

    const publicAsset = await handler(new Request(
      "https://preview.crushify.test/api/v1/publications/g12345678901234567890/assets/00000000-0000-4000-8000-000000000001",
    ));
    assert.equal(publicAsset.status, 404);
    assert.equal(databaseOperations, 0);
    assert.equal(mockStorageCreated, false);
    assert.equal(cloudinaryStorageCreated, false);
  });

  it("uses the stable project production origin when configured and rejects mismatched APP_ORIGIN", async () => {
    const productionHost = "crushify-n3l98mrkf-ltdc9divine-5816s-projects.vercel.app";
    const validHandler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "secret-token",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
      APP_ORIGIN: `https://${productionHost}`,
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: productionHost,
    });
    const validResponse = await preflight(validHandler, `https://${productionHost}`);
    assert.equal(validResponse.status, 204);

    const mismatchedHandler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "secret-token",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "production-cloud",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
      APP_ORIGIN: "https://attacker.example",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: productionHost,
    });
    const mismatchedResponse = await preflight(mismatchedHandler, "https://attacker.example");
    assert.equal(mismatchedResponse.status, 500);
    assert.equal((await mismatchedResponse.text()).includes("RUNTIME_CONFIGURATION_ERROR"), true);
  });

  it("runs the shared API contract on a local Turso file and local mock storage", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crushify-vercel-runtime-"));
    const databasePath = join(directory, "vercel.db");
    const databaseUrl = pathToFileURL(databasePath).href;
    const migrationClient = createClient({ url: databaseUrl, intMode: "number" });
    const tokenQueue: string[] = [];
    const webhookSecret = randomBytes(32).toString("hex");
    const receivingAccount = "0000000000";
    let closeRuntimeDatabase = () => undefined;
    let databaseConnections = 0;
    const storage: Storage = new MemoryStorageAdapter();
    const handler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: databaseUrl,
      STORAGE_PROVIDER: "mock",
      LOCAL_TEST_MODE: "true",
      LOCAL_TEST_CATALOG_OVERRIDE: "true",
      ENVIRONMENT: "local",
      PAYMENT_MODE: "mock",
      SEPAY_WEBHOOK_SECRET: webhookSecret,
      SEPAY_BANK_CODE: "MB",
      SEPAY_BANK_ACCOUNT: receivingAccount,
      SEPAY_ACCOUNT_NAME: "Crushify Test",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "development",
    }, {
      async connectDatabase(environment) {
        databaseConnections++;
        const connection = await connectDatabaseFromEnvironment(environment);
        closeRuntimeDatabase = connection.close;
        return connection;
      },
      createMockStorage: () => storage,
      imageNormalizer: normalizeNodeImage,
      localTestEmailSink: async (message) => {
        const token = message.text.match(/#magic_token=([A-Za-z0-9_-]+)/)?.[1];
        if (token) tokenQueue.push(token);
      },
    });

    try {
      const migrations = await loadMigrations();
      assert.deepEqual(await applyMigrations(migrationClient, migrations),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
      await verifyMigrationSchema(migrationClient, migrations);
      await migrationClient.execute("CREATE TABLE staging_schema_unexpected (id TEXT PRIMARY KEY)");
      await assert.rejects(
        verifyMigrationSchema(migrationClient, migrations),
        /tables, indexes, views, and triggers do not match the applied migrations/,
      );
      await migrationClient.execute("DROP TABLE staging_schema_unexpected");
      await verifyMigrationSchema(migrationClient, migrations);
      await migrationClient.execute("CREATE VIEW staging_schema_unexpected_view AS SELECT 1 AS id");
      await assert.rejects(
        verifyMigrationSchema(migrationClient, migrations),
        /tables, indexes, views, and triggers do not match the applied migrations/,
      );
      await migrationClient.execute("DROP VIEW staging_schema_unexpected_view");
      await verifyMigrationSchema(migrationClient, migrations);
      await migrationClient.execute(
        "CREATE TRIGGER staging_schema_unexpected_trigger AFTER INSERT ON customers BEGIN SELECT 1; END",
      );
      await assert.rejects(
        verifyMigrationSchema(migrationClient, migrations),
        /tables, indexes, views, and triggers do not match the applied migrations/,
      );
      await migrationClient.execute("DROP TRIGGER staging_schema_unexpected_trigger");
      await verifyMigrationSchema(migrationClient, migrations);
      await migrationClient.execute("DROP TRIGGER custom_design_request_events_immutable_update");
      await assert.rejects(
        verifyMigrationSchema(migrationClient, migrations),
        /tables, indexes, views, and triggers do not match the applied migrations/,
      );
      await migrationClient.execute(
        "CREATE TRIGGER custom_design_request_events_immutable_update BEFORE UPDATE ON custom_design_request_events BEGIN SELECT RAISE(ABORT, 'custom design review events are immutable'); END",
      );
      await verifyMigrationSchema(migrationClient, migrations);
      const live = await handler(requestWithOrigin("/health/live", "https://crushify.test"));
      assert.equal(live.status, 200);
      const ready = await handler(requestWithOrigin("/health/ready", "https://crushify.test"));
      assert.equal(ready.status, 200);

      const preflight = await handler(new Request("https://crushify.test/api/v1/designs", {
        method: "OPTIONS",
        headers: {
          Origin: "https://crushify.test",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type,idempotency-key,x-csrf-token",
        },
      }));
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get("access-control-allow-origin"), "https://crushify.test");
      assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
      assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /idempotency-key/i);

      const deniedPreflight = await handler(new Request("https://crushify.test/api/v1/designs", {
        method: "OPTIONS",
        headers: {
          Origin: "https://attacker.example",
          "Access-Control-Request-Method": "POST",
        },
      }));
      assert.equal(deniedPreflight.status, 403);
      assert.equal(deniedPreflight.headers.get("access-control-allow-origin"), null);

      const wrongMethod = await handler(requestWithOrigin("/not-a-route", "https://crushify.test", {
        method: "GET",
      }));
      assert.equal(wrongMethod.status, 404);
      assert.equal(wrongMethod.headers.get("cache-control"), "no-store");
      assert.equal(wrongMethod.headers.get("x-content-type-options"), "nosniff");
      assert.equal(wrongMethod.headers.get("referrer-policy"), "no-referrer");
      assert.equal(wrongMethod.headers.get("x-frame-options"), "DENY");

      const removedStagingRoute = await handler(new Request("https://crushify.test/api/ops/staging"));
      assert.equal(removedStagingRoute.status, 404);

      const originalInfo = console.info;
      console.info = (message?: unknown, details?: unknown, ...extra: unknown[]) => {
        if (message === "Local-only Crushify magic link" && details && typeof details === "object" &&
            "text" in details && typeof details.text === "string") {
          const token = details.text.match(/#magic_token=([A-Za-z0-9_-]+)/)?.[1];
          if (token) tokenQueue.push(token);
          return;
        }
        originalInfo(message, details, ...extra);
      };
      try {
        const contract = await runDatabaseContract({
          request: async (path: string, session?: { cookies: string[]; csrf: string }, options = {}) => {
            const settings = options as {
              method?: string;
              mutating?: boolean;
              json?: unknown;
              token?: string;
              headers?: HeadersInit;
              body?: BodyInit;
            };
            const headers = new Headers(settings.headers);
            if (session?.cookies.length) headers.set("Cookie", session.cookies.join("; "));
            if (settings.mutating ||
                ["POST", "PUT", "PATCH", "DELETE"].includes(settings.method ?? "")) {
              headers.set("Origin", "https://crushify.test");
              if (session?.csrf) headers.set("X-CSRF-Token", session.csrf);
            }
            if (settings.json !== undefined) headers.set("Content-Type", "application/json");
            if (settings.token) headers.set("Authorization", `Bearer ${settings.token}`);
            if (path === "/customers/session" || path === "/customers/session/verify") {
              headers.set("x-vercel-forwarded-for", "198.51.100.40");
            }
            const response = await handler(new Request(`https://crushify.test/api/v1${path}`, {
              method: settings.method ?? "GET",
              headers,
              body: settings.json === undefined ? settings.body : JSON.stringify(settings.json),
            }));
            const body = response.status === 204 ||
              !response.headers.get("content-type")?.includes("application/json")
              ? null
              : await response.json();
            return { response, body };
          },
          getMagicToken: async () => {
            const token = tokenQueue.shift();
            assert.ok(token, "Vercel local-test email should capture a magic link token");
            return token;
          },
          label: "Vercel adapter + Turso local file + mock storage",
          resetRateLimits: async () => {
            await migrationClient.execute("DELETE FROM auth_rate_limits");
          },
        });
        await runPaymentContract({
          request: async (path: string, session?: { cookies: string[]; csrf: string }, options = {}) => {
            const settings = options as {
              method?: string;
              mutating?: boolean;
              json?: unknown;
              token?: string;
              headers?: HeadersInit;
              body?: BodyInit;
            };
            const headers = new Headers(settings.headers);
            if (session?.cookies.length) headers.set("Cookie", session.cookies.join("; "));
            if (settings.token) headers.set("Authorization", `Bearer ${settings.token}`);
            if (settings.mutating ||
                ["POST", "PUT", "PATCH", "DELETE"].includes(settings.method ?? "")) {
              headers.set("Origin", "https://crushify.test");
              if (session?.csrf) headers.set("X-CSRF-Token", session.csrf);
            }
            if (settings.json !== undefined) headers.set("Content-Type", "application/json");
            const response = await handler(new Request(`https://crushify.test/api/v1${path}`, {
              method: settings.method ?? "GET",
              headers,
              body: settings.json === undefined ? settings.body : JSON.stringify(settings.json),
            }));
            const body = response.status === 204 ||
              !response.headers.get("content-type")?.includes("application/json")
              ? null
              : await response.json();
            return { response, body };
          },
          async seedPrice(amount) {
            const versions = await migrationClient.execute(
              `SELECT t.id AS template_id, t.current_schema_version AS schema_version
               FROM templates t
               JOIN template_versions v ON v.template_id = t.id
                 AND v.schema_version = t.current_schema_version AND v.status = 'ACTIVE'
               WHERE t.status = 'ACTIVE' ORDER BY t.id`,
            );
            for (const version of versions.rows) {
              await migrationClient.execute({
                sql: `INSERT INTO template_prices (
                  id, template_id, schema_version, currency, amount_minor, is_active, created_at, updated_at
                ) VALUES (?, ?, ?, 'VND', ?, 1, ?, ?)`,
                args: [
                  `test-price-${crypto.randomUUID()}`,
                  String(version.template_id),
                  Number(version.schema_version),
                  amount,
                  new Date().toISOString(),
                  new Date().toISOString(),
                ],
              });
            }
            for (const [planId, priceId] of [
              ["1-month", "test-storage-price-1"],
              ["3-months", "test-storage-price-3"],
              ["6-months", "test-storage-price-6"],
              ["12-months", "test-storage-price-12"],
              ["lifetime", "test-storage-price-life"],
            ]) {
              await migrationClient.execute({
                sql: `INSERT INTO storage_plan_prices (
                  id, storage_plan_id, currency, amount_minor, is_active, created_at, updated_at
                ) VALUES (?, ?, 'VND', 1000, 1, ?, ?)`,
                args: [priceId, planId, new Date().toISOString(), new Date().toISOString()],
              });
            }
          },
          owner: contract.owner,
          otherOwner: contract.other,
          designId: contract.designId,
          webhookSecret,
          receivingAccount,
          async cancelOrder(orderId: string) {
            await migrationClient.batch([
              {
                sql: "UPDATE orders SET status = 'CANCELLED' WHERE id = ?",
                args: [orderId],
              },
              {
                sql: "UPDATE payments SET status = 'CANCELLED' WHERE order_id = ? AND status = 'PENDING'",
                args: [orderId],
              },
            ], "write");
          },
          async expireOrder(orderId: string) {
            await migrationClient.execute({
              sql: "UPDATE orders SET expires_at = ? WHERE id = ?",
              args: ["2000-01-01T00:00:00.000Z", orderId],
            });
          },
          async inspectWebhookOutcomes(transactionIds: string[]) {
            const result = await migrationClient.execute({
              sql: `SELECT outcome FROM payment_webhook_events
                WHERE provider = 'SEPAY' AND event_id IN (?, ?)`,
              args: transactionIds,
            });
            return result.rows.map((row) => String(row.outcome));
          },
          async inspectWebhookEvent(transactionId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT event_id, outcome, review_reason, payload_hash, raw_payload, processed_at,
                    processing_attempts, provider_transaction_id, order_reference,
                    expected_amount_minor, actual_amount_minor
                FROM payment_webhook_events WHERE provider = 'SEPAY' AND event_id = ?`,
              args: [transactionId],
            });
            assert.equal(result.rows.length, 1);
            return result.rows[0];
          },
          async inspectSettlementEvidence(transactionId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT COUNT(*) AS count FROM payment_settlement_evidence
                    WHERE provider = 'SEPAY' AND evidence_source = 'SEPAY_WEBHOOK'
                      AND source_transaction_id = ?`,
              args: [transactionId],
            });
            return Number(result.rows[0]?.count ?? 0);
          },
          async setPublicationExpiry(publicationId: string, expiresAt: string) {
            await migrationClient.batch([
              {
                sql: "UPDATE publications SET expires_at = ? WHERE id = ?",
                args: [expiresAt, publicationId],
              },
              {
                sql: `UPDATE storage_entitlements SET expires_at = ?, status = 'ACTIVE'
                      WHERE publication_id = ? AND status IN ('ACTIVE','EXPIRED')`,
                args: [expiresAt, publicationId],
              },
            ], "write");
          },
          async setPublicationEntitlementStatus(publicationId: string, status: string) {
            await migrationClient.execute({
              sql: `UPDATE storage_entitlements SET status = ?
                    WHERE id = (
                      SELECT id FROM storage_entitlements WHERE publication_id = ?
                      ORDER BY created_at DESC, id DESC LIMIT 1
                    )`,
              args: [status, publicationId],
            });
          },
          async countOrdersForDesign(designId: string) {
            const result = await migrationClient.execute({
              sql: "SELECT COUNT(*) AS count FROM orders WHERE design_id = ?",
              args: [designId],
            });
            return Number(result.rows[0]?.count ?? 0);
          },
          async deactivateTemplatePrice() {
            await migrationClient.execute(
              "UPDATE template_prices SET is_active = 0 WHERE template_id = 'our-universe' AND schema_version = 1",
            );
          },
          async inspectEntitlement(orderId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT activated_at, starts_at, previous_expires_at, expires_at, status
                    FROM storage_entitlements WHERE order_id = ?`,
              args: [orderId],
            });
            assert.equal(result.rows.length, 1);
            return result.rows[0];
          },
          async inspectOrderArtifacts(orderId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT
                (SELECT COUNT(*) FROM payments WHERE order_id = ?) AS payments,
                (SELECT COUNT(*) FROM payment_webhook_events e
                 JOIN payments p ON p.provider = e.provider AND p.provider_payment_id = e.event_id
                 WHERE p.order_id = ? AND e.outcome = 'PROCESSED') AS processed_events,
                (SELECT COUNT(*) FROM publications WHERE order_id = ?) AS publications,
                (SELECT COUNT(*) FROM storage_entitlements WHERE order_id = ?) AS entitlements,
                (SELECT COUNT(*) FROM fulfillment_jobs WHERE order_id = ?) AS fulfillment_jobs,
                (SELECT COUNT(*) FROM fulfillment_jobs WHERE order_id = ? AND status = 'FAILED') AS failed_jobs`,
              args: [orderId, orderId, orderId, orderId, orderId, orderId],
            });
            const row = result.rows[0]!;
            return {
              payments: Number(row.payments),
              processedEvents: Number(row.processed_events),
              publications: Number(row.publications),
              entitlements: Number(row.entitlements),
              fulfillmentJobs: Number(row.fulfillment_jobs),
              ...(Number(row.failed_jobs) ? { failedJobs: Number(row.failed_jobs) } : {}),
            };
          },
          async setPaymentCurrency(orderId: string, currency: string) {
            await migrationClient.execute({
              sql: "UPDATE payments SET currency = ? WHERE order_id = ?",
              args: [currency, orderId],
            });
          },
          async restorePaymentCurrency(orderId: string) {
            await migrationClient.execute({
              sql: "UPDATE payments SET currency = 'VND' WHERE order_id = ?",
              args: [orderId],
            });
          },
          async failPublicationCreation(orderId: string) {
            await migrationClient.execute(
              `CREATE TRIGGER reject_test_publication_creation BEFORE INSERT ON publications
               WHEN NEW.order_id = '${orderId}'
               BEGIN SELECT RAISE(ABORT, 'forced publication creation failure'); END`,
            );
          },
          async restorePublicationCreation() {
            await migrationClient.execute("DROP TRIGGER reject_test_publication_creation");
          },
          async inspectFulfillmentJob(orderId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT status, attempts, last_error_code, started_at, completed_at,
                    next_attempt_at, lease_token, lease_expires_at, last_failure_at
                    FROM fulfillment_jobs WHERE order_id = ?`,
              args: [orderId],
            });
            assert.equal(result.rows.length, 1);
            return result.rows[0]!;
          },
          async makeFulfillmentJobDue(orderId: string) {
            await migrationClient.execute({
              sql: `UPDATE fulfillment_jobs SET next_attempt_at = '2000-01-01T00:00:00.000Z'
                    WHERE order_id = ? AND status = 'FAILED'`,
              args: [orderId],
            });
          },
          async setFulfillmentJobLease(orderId: string, token: string, expiresAt: string) {
            await migrationClient.execute({
              sql: `UPDATE fulfillment_jobs SET status = 'PROCESSING', next_attempt_at = NULL,
                    lease_token = ?, lease_expires_at = ?, updated_at = ?
                    WHERE order_id = ?`,
              args: [token, expiresAt, new Date().toISOString(), orderId],
            });
          },
          async setFulfillmentJobAttempts(orderId: string, attempts: number) {
            await migrationClient.execute({
              sql: `UPDATE fulfillment_jobs SET status = 'FAILED', attempts = ?,
                    next_attempt_at = '2000-01-01T00:00:00.000Z',
                    lease_token = NULL, lease_expires_at = NULL
                    WHERE order_id = ?`,
              args: [attempts, orderId],
            });
          },
          async runConcurrentFulfillmentClaims(orderId: string) {
            const baseDatabase = new TursoDatabaseAdapter(migrationClient);
            await migrationClient.execute({
              sql: `UPDATE fulfillment_jobs SET next_attempt_at = '2000-01-01T00:00:00.000Z'
                    WHERE order_id = ? AND status = 'FAILED'`,
              args: [orderId],
            });
            const before = await migrationClient.execute({
              sql: "SELECT attempts FROM fulfillment_jobs WHERE order_id = ?",
              args: [orderId],
            });
            const blocked = pauseFirstFulfillmentClaim(baseDatabase);
            const env = {
              DB: blocked.database,
              STORAGE: storage,
              ENVIRONMENT: "local" as const,
              APP_ORIGIN: "https://crushify.test",
            };
            const first = handleFulfillmentForOrder(env, orderId);
            await blocked.waitForClaim;
            let second: Awaited<ReturnType<typeof handleFulfillmentForOrder>> | undefined;
            try {
              second = await handleFulfillmentForOrder({
                ...env,
                DB: baseDatabase,
              }, orderId);
            } finally {
              blocked.release();
            }
            await first;
            const after = await migrationClient.execute({
              sql: "SELECT status, attempts FROM fulfillment_jobs WHERE order_id = ?",
              args: [orderId],
            });
            return {
              claimed: Number(after.rows[0]?.attempts) - Number(before.rows[0]?.attempts),
              completed: after.rows[0]?.status === "COMPLETED" ? 1 : 0,
              competingCompleted: second?.completed === true,
            };
          },
          async assertRecoveryIgnoresOrder(orderId: string, failedPayment = false) {
            if (failedPayment) {
              await migrationClient.execute({
                sql: "UPDATE payments SET status = 'FAILED' WHERE order_id = ? AND status = 'PENDING'",
                args: [orderId],
              });
            }
            await migrationClient.execute({
              sql: `INSERT INTO fulfillment_jobs (id, order_id, status, created_at, updated_at)
                    VALUES (?, ?, 'PENDING', ?, ?) ON CONFLICT(order_id) DO NOTHING`,
              args: [crypto.randomUUID(), orderId, new Date().toISOString(), new Date().toISOString()],
            });
            const result = await recoverPendingFulfillments({
              DB: new TursoDatabaseAdapter(migrationClient),
              STORAGE: storage,
              ENVIRONMENT: "local",
              APP_ORIGIN: "https://crushify.test",
            });
            const job = await migrationClient.execute({
              sql: "SELECT status, attempts FROM fulfillment_jobs WHERE order_id = ?",
              args: [orderId],
            });
            assert.equal(job.rows[0]?.status, "PENDING");
            assert.equal(Number(job.rows[0]?.attempts), 0);
            assert.equal(result.attempted, 0);
          },
          async failPublicationPublishing(orderId: string) {
            await migrationClient.execute(
              `CREATE TRIGGER reject_test_publication_publishing BEFORE UPDATE OF status ON publications
               WHEN NEW.status = 'PUBLISHED' AND EXISTS (
                 SELECT 1 FROM publications target
                 WHERE target.id = NEW.id AND (
                   target.order_id = '${orderId}' OR target.id = (
                     SELECT renewal_publication_id FROM orders WHERE id = '${orderId}'
                   )
                 )
               )
               BEGIN SELECT RAISE(ABORT, 'forced publication publish failure'); END`,
            );
          },
          async restorePublicationPublishing() {
            await migrationClient.execute("DROP TRIGGER reject_test_publication_publishing");
          },
          async inspectPublicationIdentity(orderId: string) {
            const result = await migrationClient.execute({
              sql: `SELECT id, slug FROM publications
                    WHERE order_id = ? OR id = (
                      SELECT renewal_publication_id FROM orders WHERE id = ?
                    ) LIMIT 1`,
              args: [orderId, orderId],
            });
            return result.rows[0] ?? null;
          },
          async recoverFulfillments() {
            return recoverPendingFulfillments({
              DB: new TursoDatabaseAdapter(migrationClient),
              STORAGE: storage,
              ENVIRONMENT: "local",
              APP_ORIGIN: "https://crushify.test",
            });
          },
          async failOrderPayment(orderId: string) {
            await migrationClient.execute(
              `CREATE TRIGGER reject_test_order_paid BEFORE UPDATE OF status ON orders
               WHEN NEW.id = '${orderId}' AND NEW.status = 'PAID'
               BEGIN SELECT RAISE(ABORT, 'forced payment transaction failure'); END`,
            );
          },
          async restoreOrderPayment() {
            await migrationClient.execute("DROP TRIGGER reject_test_order_paid");
          },
          allTemplates: true,
          expectedMode: "mock",
          label: "Vercel adapter + local mock settlement",
        });
        const uploadDesign = await handler(requestWithOrigin("/designs", "https://crushify.test", {
          method: "POST",
          headers: {
            Cookie: contract.owner.cookies.join("; "),
            "X-CSRF-Token": contract.owner.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ template_id: "our-universe", schema_version: 1 }),
        }));
        assert.equal(uploadDesign.status, 201);
        const uploadGrant = await handler(requestWithOrigin("/assets/upload-url", "https://crushify.test", {
          method: "POST",
          headers: {
            Cookie: contract.owner.cookies.join("; "),
            "X-CSRF-Token": contract.owner.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            design_id: (await uploadDesign.json() as { design_id: string }).design_id,
            media_type: "image/png",
            size: 1,
          }),
        }));
        assert.equal(uploadGrant.status, 201);
        assert.equal((await uploadGrant.json() as { max_bytes: number }).max_bytes, VERCEL_UPLOAD_MAX_BYTES);
      } finally {
        console.info = originalInfo;
      }

      assert.equal(databaseConnections, 1, "warm runtime should reuse its Turso connection");
      assert.equal(VERCEL_UPLOAD_MAX_BYTES, 4 * 1024 * 1024);
    } finally {
      closeRuntimeDatabase();
      migrationClient.close();
      if (process.platform === "win32") {
        const cleanup = spawn(
          process.execPath,
          [
            "-e",
            "const fs=require('node:fs');setTimeout(()=>fs.rmSync(process.argv[1],{recursive:true,force:true}),3000)",
            directory,
          ],
          { detached: true, stdio: "ignore", windowsHide: true },
        );
        cleanup.unref();
      } else {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it("runs the customer order and publication contract in isolated Preview mode with local test doubles", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crushify-vercel-preview-contract-"));
    const databasePath = join(directory, "preview-contract.db");
    const databaseUrl = pathToFileURL(databasePath).href;
    const migrationClient = createClient({ url: databaseUrl, intMode: "number" });
    const database = new TursoDatabaseAdapter(migrationClient);
    let storageInitializations = 0;
    const lifecycleSecret = randomBytes(32).toString("hex");
    const tokens: string[] = [];
    const webhookSecret = randomBytes(32).toString("hex");
    const receivingAccount = "0000000000";
    const emailAddresses = ["preview-owner@example.test", "preview-other@example.test"];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://api.resend.com/emails");
      assert.equal(new Headers(init?.headers).get("authorization"),
        "Bearer synthetic-preview-resend-key");
      const payload = JSON.parse(String(init?.body)) as { to: string[]; text: string };
      assert.equal(payload.to.length, 1);
      assert.ok(emailAddresses.includes(payload.to[0]));
      const token = payload.text.match(/#magic_token=([A-Za-z0-9_-]+)/)?.[1];
      if (token) tokens.push(token);
      return new Response(null, { status: 200 });
    };
    const handler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_STAGING_DATABASE_URL: "libsql://crushify-staging-test-org.turso.io",
      TURSO_STAGING_AUTH_TOKEN: "synthetic-staging-token",
      PREVIEW_CUSTOMER_FLOW_ENABLED: "true",
      PREVIEW_ASSET_UPLOADS_ENABLED: "false",
      PREVIEW_AUTH_ALLOWED_EMAILS: emailAddresses.join(","),
      ADMIN_EMAILS: emailAddresses[0],
      PREVIEW_MAIL_PROVIDER: "resend",
      PREVIEW_MAIL_API_KEY: "synthetic-preview-resend-key",
      PREVIEW_MAIL_FROM_EMAIL: "Crushify Preview <noreply@preview.example.test>",
      PREVIEW_PAYMENT_MODE: "sepay-test",
      PREVIEW_SEPAY_WEBHOOK_SECRET: webhookSecret,
      PREVIEW_SEPAY_BANK_CODE: "MB",
      PREVIEW_SEPAY_BANK_ACCOUNT: receivingAccount,
      PREVIEW_SEPAY_ACCOUNT_NAME: "Crushify Preview",
      STAGING_LIFECYCLE_SECRET: lifecycleSecret,
      ENVIRONMENT: "staging",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview-crushify.test",
      VERCEL_BRANCH_URL: "preview-guest-mode.crushify.test",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
    }, {
      async connectDatabase(environment) {
        assert.equal(environment.TURSO_DATABASE_URL, undefined,
          "Preview must not fall back to generic Turso credentials");
        assert.equal(environment.TURSO_STAGING_DATABASE_URL,
          "libsql://crushify-staging-test-org.turso.io");
        return { database, close: () => undefined };
      },
      createCloudinaryStorage() {
        storageInitializations++;
        return new MemoryStorageAdapter();
      },
      createMockStorage() {
        storageInitializations++;
        return new MemoryStorageAdapter();
      },
    });

    const request = async (
      path: string,
      session?: { cookies: string[]; csrf: string } | null,
      options: Record<string, unknown> = {},
    ) => {
      const settings = options as {
        method?: string;
        mutating?: boolean;
        json?: unknown;
        token?: string;
        headers?: HeadersInit;
        body?: BodyInit;
      };
      const headers = new Headers(settings.headers);
      if (session?.cookies.length) headers.set("Cookie", session.cookies.join("; "));
      if (settings.token) headers.set("Authorization", `Bearer ${settings.token}`);
      if (settings.mutating || ["POST", "PUT", "PATCH", "DELETE"].includes(settings.method ?? "")) {
        headers.set("Origin", "https://preview-guest-mode.crushify.test");
        if (session?.csrf) headers.set("X-CSRF-Token", session.csrf);
      }
      if (settings.json !== undefined) headers.set("Content-Type", "application/json");
      if (path === "/customers/session" || path === "/customers/session/verify") {
        headers.set("x-vercel-forwarded-for", "198.51.100.41");
      }
      const response = await handler(new Request(`https://preview-guest-mode.crushify.test/api/v1${path}`, {
        method: settings.method ?? "GET",
        headers,
        body: settings.json === undefined ? settings.body : JSON.stringify(settings.json),
      }));
      const body = response.status === 204 ||
        !response.headers.get("content-type")?.includes("application/json")
        ? null
        : await response.json();
      return { response, body };
    };

    try {
      const migrations = await loadMigrations();
      assert.deepEqual(await applyMigrations(migrationClient, migrations),
        migrations.map((migration) => migration.version));
      await verifyMigrationSchema(migrationClient, migrations);

      const signIn = async (email: string) => {
        const login = await request("/customers/session", null, {
          method: "POST",
          json: { email },
        });
        assert.equal(login.response.status, 202);
        assert.deepEqual(login.body, {
          message: "If the address can be used, a sign-in link has been sent.",
        });
        assert.doesNotMatch(JSON.stringify(login.body), /magic_token|synthetic-preview-resend-key/);
        const token = tokens.shift();
        assert.ok(token, "mocked Preview Resend captures the one-time token");
        const verified = await request("/customers/session/verify", null, {
          method: "POST",
          json: { token },
        });
        assert.equal(verified.response.status, 200);
        const cookies = verified.response.headers.getSetCookie().map((value) => value.split(";", 1)[0]);
        const csrf = cookies.find((value) => value.startsWith("crushify_csrf="))?.split("=", 2)[1];
        assert.ok(csrf);
        return { cookies, csrf };
      };
      const owner = await signIn(emailAddresses[0]);
      const otherOwner = await signIn(emailAddresses[1]);
      assert.equal((await request("/admin/operations", owner)).response.status, 200);
      assert.equal((await request("/admin/operations", otherOwner)).response.status, 403);
      const design = await request("/designs", owner, {
        method: "POST",
        mutating: true,
        json: { template_id: "our-universe", schema_version: 1 },
      });
      assert.equal(design.response.status, 201);
      const unauthenticatedUpload = await request("/assets/upload-url", null, {
        method: "POST",
        json: {},
      });
      assert.equal(unauthenticatedUpload.response.status, 401);
      const uploadWithoutCsrf = await request("/assets/upload-url", {
        cookies: owner.cookies,
        csrf: "",
      }, {
        method: "POST",
        mutating: true,
        json: {},
      });
      assert.equal(uploadWithoutCsrf.response.status, 403);
      const disabledUpload = await request("/assets/upload-url", owner, {
        method: "POST",
        mutating: true,
        json: {},
      });
      assert.equal(disabledUpload.response.status, 503);
      assert.equal(disabledUpload.body.error.code, "ASSET_UPLOADS_DISABLED");
      const disabledDelete = await request(`/assets/${crypto.randomUUID()}`, owner, {
        method: "DELETE",
        mutating: true,
      });
      assert.equal(disabledDelete.response.status, 503);
      assert.equal(disabledDelete.body.error.code, "ASSET_UPLOADS_DISABLED");
      const assetId = crypto.randomUUID();
      const disabledContent = await request(`/assets/${assetId}/content`, null, {
        method: "PUT",
        body: new Uint8Array(),
      });
      assert.equal(disabledContent.response.status, 503);
      assert.equal(disabledContent.body.error.code, "ASSET_UPLOADS_DISABLED");
      const disabledComplete = await request(`/assets/${assetId}/complete`, owner, {
        method: "POST",
        mutating: true,
      });
      assert.equal(disabledComplete.response.status, 503);
      assert.equal(disabledComplete.body.error.code, "ASSET_UPLOADS_DISABLED");

      const catalog = await request("/catalog");
      assert.equal(catalog.response.status, 200);
      assert.equal(catalog.body.checkout_enabled, true);
      assert.deepEqual(catalog.body.storage_durations.map((plan: { amount_minor: number }) =>
        plan.amount_minor), [59_000, 79_000, 109_000, 169_000, 199_000]);

      const customizedData = {
        ...design.body.data,
        sender: "Preview Test",
        headline: "A private Preview draft",
        mainMessage: "Synthetic SePay Test-mode journey",
      };
      const saved = await request(`/designs/${design.body.design_id}`, owner, {
        method: "PUT",
        mutating: true,
        json: {
          schema_version: design.body.schema_version,
          expected_revision: design.body.revision,
          data: customizedData,
        },
      });
      assert.equal(saved.response.status, 200);

      const privatePreview = await request(`/designs/${design.body.design_id}/preview`, owner, {
        method: "POST",
        mutating: true,
      });
      assert.equal(privatePreview.response.status, 201);
      const previewData = await request("/previews", null, { token: privatePreview.body.token });
      assert.equal(previewData.response.status, 200);
      assert.equal(previewData.body.data.mainMessage, customizedData.mainMessage);

      const crossOwner = await request(`/designs/${design.body.design_id}`, otherOwner);
      assert.equal(crossOwner.response.status, 404);
      const createdOrder = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `preview-order-${crypto.randomUUID()}` },
        json: {
          design_id: design.body.design_id,
          storage_plan_id: "1-month",
          asset_consents: [],
        },
      });
      assert.equal(createdOrder.response.status, 201);
      assert.equal(createdOrder.body.total_minor, 59_000);
      assert.equal(createdOrder.body.payment.provider, "SEPAY");
      assert.equal(createdOrder.body.status, "AWAITING_PAYMENT");

      const photoOrder = await request("/orders", owner, {
        method: "POST",
        mutating: true,
        headers: { "Idempotency-Key": `preview-photo-order-${crypto.randomUUID()}` },
        json: {
          design_id: design.body.design_id,
          storage_plan_id: "1-month",
          asset_consents: [],
        },
      });
      assert.equal(photoOrder.response.status, 201);
      const photoAssetId = crypto.randomUUID();
      const photoNow = new Date().toISOString();
      const photoOwner = await migrationClient.execute(
        "SELECT customer_id FROM designs WHERE id = ?",
        [design.body.design_id],
      );
      const photoCustomerId = String(photoOwner.rows[0]?.customer_id);
      await migrationClient.execute({
        sql: `INSERT INTO assets (
                id, customer_id, design_id, object_key, visibility, status, media_type,
                byte_size, sha256, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'PRIVATE', 'READY', 'image/png', 4, ?, ?, ?)`,
        args: [
          photoAssetId, photoCustomerId, design.body.design_id, `private/${photoAssetId}.png`,
          "d".repeat(64), photoNow, photoNow,
        ],
      });
      await migrationClient.execute(
        "INSERT INTO order_asset_refs (order_id, asset_id, created_at) VALUES (?, ?, ?)",
        [photoOrder.body.order_id, photoAssetId, photoNow],
      );

      const photoTimestamp = Math.floor(Date.now() / 1000);
      const photoWebhookBody = JSON.stringify({
        id: `photo-${String(Date.now())}`,
        accountNumber: receivingAccount,
        code: photoOrder.body.payment.reference,
        transferType: "in",
        transferAmount: photoOrder.body.total_minor,
      });
      const photoSignature = createHmac("sha256", webhookSecret)
        .update(`${photoTimestamp}.${photoWebhookBody}`)
        .digest("hex");
      const blockedPhotoSettlement = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SePay-Timestamp": String(photoTimestamp),
          "X-SePay-Signature": `sha256=${photoSignature}`,
        },
        body: photoWebhookBody,
      });
      assert.equal(blockedPhotoSettlement.response.status, 200);
      const photoStatus = await request(`/orders/${photoOrder.body.order_id}/status`, owner);
      assert.equal(photoStatus.body.status, "MANUAL_REVIEW");
      const photoWebhookReview = await migrationClient.execute(
        `SELECT review_reason FROM payment_webhook_events
         WHERE provider = 'SEPAY' AND event_id = ?`,
        [JSON.parse(photoWebhookBody).id],
      );
      assert.match(String(photoWebhookReview.rows[0]?.review_reason ?? ""),
        /Preview asset uploads are disabled/i);

      const timestamp = Math.floor(Date.now() / 1000);
      const webhookBody = JSON.stringify({
        id: String(Date.now() * 100 + 99),
        accountNumber: receivingAccount,
        code: createdOrder.body.payment.reference,
        transferType: "in",
        transferAmount: createdOrder.body.total_minor,
      });
      const signature = createHmac("sha256", webhookSecret)
        .update(`${timestamp}.${webhookBody}`)
        .digest("hex");
      const settled = await request("/payments/sepay/webhook", null, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-SePay-Timestamp": String(timestamp),
          "X-SePay-Signature": `sha256=${signature}`,
        },
        body: webhookBody,
      });
      assert.equal(settled.response.status, 200);

      const status = await request(`/orders/${createdOrder.body.order_id}/status`, owner);
      assert.equal(status.response.status, 200);
      assert.equal(status.body.status, "FULFILLED");
      const websites = await request("/publications", owner);
      const website = websites.body.websites.find((row: { design_id: string }) =>
        row.design_id === design.body.design_id);
      assert.equal(website.publication_status, "PUBLISHED");
      assert.ok(website.storage_plan.expires_at);
      const publicSlug = new URL(website.public_url).pathname.split("/").at(-1);
      const publication = await request(`/publications/${publicSlug}`);
      assert.equal(publication.response.status, 200);
      assert.equal(publication.body.data.mainMessage, customizedData.mainMessage);
      const disabledConsent = await request(
        `/publications/${website.publication_id}/assets/${assetId}/consent`,
        owner,
        { method: "POST", mutating: true, json: {} },
      );
      assert.equal(disabledConsent.response.status, 503);
      assert.equal(disabledConsent.body.error.code, "ASSET_UPLOADS_DISABLED");
      const unpublishedAsset = await request(
        `/publications/${publicSlug}/assets/${crypto.randomUUID()}`,
      );
      assert.equal(unpublishedAsset.response.status, 404);

      const lifecycle = await handler(new Request(
        "https://preview-guest-mode.crushify.test/api/ops/staging/publication-lifecycle",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${lifecycleSecret}` },
        },
      ));
      assert.equal(lifecycle.status, 200);
      assert.equal(storageInitializations, 0);
    } finally {
      globalThis.fetch = originalFetch;
      migrationClient.close();
      if (process.platform === "win32") {
        const cleanup = spawn(
          process.execPath,
          [
            "-e",
            "const fs=require('node:fs');setTimeout(()=>fs.rmSync(process.argv[1],{recursive:true,force:true}),3000)",
            directory,
          ],
          { detached: true, stdio: "ignore", windowsHide: true },
        );
        cleanup.unref();
      } else {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it("fails closed for missing providers and does not expose connection details", async () => {
    let connectCalls = 0;
    const missingDatabase = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      STORAGE_PROVIDER: "mock",
      LOCAL_TEST_MODE: "true",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "development",
    }, {
      async connectDatabase() {
        connectCalls++;
        throw new Error("should not be called");
      },
    });
    const databaseResponse = await missingDatabase(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(databaseResponse.status, 500);
    assert.equal((await databaseResponse.text()).includes("should not be called"), false);

    const missingStorage = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "file:local.db",
      STORAGE_PROVIDER: "cloudinary",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "development",
    }, {
      async connectDatabase() {
        connectCalls++;
        throw new Error("should not be called");
      },
    });
    const storageResponse = await missingStorage(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(storageResponse.status, 500);
    assert.equal((await storageResponse.text()).includes("should not be called"), false);
    assert.equal(connectCalls, 0);

    const previewFileDatabase = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "file:local.db",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "cloud",
      CLOUDINARY_API_KEY: "key",
      CLOUDINARY_API_SECRET: "secret",
      VERCEL_ENV: "preview",
      VERCEL_URL: "preview-crushify.vercel.app",
    });
    const previewResponse = await previewFileDatabase(
      new Request("https://crushify.test/api/v1/customers/me"),
    );
    assert.equal(previewResponse.status, 500, "deployed Vercel environments must not use file databases");
  });

  it("preserves API cookies and request routing through the Vercel Node adapter", async () => {
    const directory = await mkdtemp(join(tmpdir(), "crushify-vercel-http-"));
    const databasePath = join(directory, "http.db");
    const databaseUrl = pathToFileURL(databasePath).href;
    const migrationClient = createClient({ url: databaseUrl, intMode: "number" });
    const envNames = [
      "DATABASE_PROVIDER",
      "TURSO_DATABASE_URL",
      "TURSO_AUTH_TOKEN",
      "STORAGE_PROVIDER",
      "LOCAL_TEST_MODE",
      "APP_ORIGIN",
      "VERCEL_ENV",
      "VERCEL_URL",
      "ADMIN_EMAILS",
      "LOCAL_TEST_MAIL_SINK_URL",
    ];
    const originalEnvironment = new Map(envNames.map((name) => [name, process.env[name]]));
    const tokenQueue: string[] = [];
    const server = createServer((request, response) => {
      if (request.method === "POST" && request.url === "/__crushify_test_email_sink") {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
          if (body.length > 64 * 1024) response.writeHead(413).end();
        });
        request.on("end", () => {
          try {
            const message = JSON.parse(body) as { text?: unknown };
            const token = typeof message.text === "string"
              ? message.text.match(/#magic_token=([A-Za-z0-9_-]+)/)?.[1]
              : undefined;
            if (!token) {
              response.writeHead(400).end();
              return;
            }
            tokenQueue.push(token);
            response.writeHead(204).end();
          } catch {
            response.writeHead(400).end();
          }
        });
        return;
      }
      void nodeHandler(request, response);
    });

    try {
      assert.deepEqual(await applyMigrations(migrationClient, await loadMigrations()),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
      process.env.DATABASE_PROVIDER = "turso";
      process.env.TURSO_DATABASE_URL = databaseUrl;
      process.env.TURSO_AUTH_TOKEN = "";
      process.env.STORAGE_PROVIDER = "mock";
      process.env.LOCAL_TEST_MODE = "true";
      process.env.VERCEL_ENV = "development";
      process.env.ADMIN_EMAILS = " VERCEL-ADMIN@EXAMPLE.TEST ";
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address() as AddressInfo;
      const origin = `http://127.0.0.1:${address.port}`;
      process.env.APP_ORIGIN = origin;
      process.env.LOCAL_TEST_MAIL_SINK_URL = `${origin}/__crushify_test_email_sink`;

      const originalInfo = console.info;
      console.info = (message?: unknown, details?: unknown, ...extra: unknown[]) => {
        if (message === "Local-only Crushify magic link" && details && typeof details === "object" &&
            "text" in details && typeof details.text === "string") {
          const token = details.text.match(/#magic_token=([A-Za-z0-9_-]+)/)?.[1];
          if (token) tokenQueue.push(token);
          return;
        }
        originalInfo(message, details, ...extra);
      };
      try {
        const baseUrl = origin;
        const request = async (path: string, session?: { cookies: string[]; csrf: string }, options = {}) => {
          const settings = options as {
            method?: string;
            mutating?: boolean;
            json?: unknown;
            token?: string;
            headers?: HeadersInit;
            body?: BodyInit;
          };
          const headers = new Headers(settings.headers);
          if (session?.cookies.length) headers.set("Cookie", session.cookies.join("; "));
          if (settings.mutating ||
              ["POST", "PUT", "PATCH", "DELETE"].includes(settings.method ?? "")) {
            headers.set("Origin", origin);
            if (session?.csrf) headers.set("X-CSRF-Token", session.csrf);
          }
          if (settings.json !== undefined) headers.set("Content-Type", "application/json");
          if (settings.token) headers.set("Authorization", `Bearer ${settings.token}`);
          if (path === "/customers/session" || path === "/customers/session/verify") {
            headers.set("x-vercel-forwarded-for", "198.51.100.41");
          }
          const response = await fetch(`${baseUrl}/api/v1${path}`, {
            method: settings.method ?? "GET",
            headers,
            body: settings.json === undefined ? settings.body : JSON.stringify(settings.json),
          });
          const body = response.status === 204 ||
            !response.headers.get("content-type")?.includes("application/json")
            ? null
            : await response.json();
          return { response, body };
        };
        const live = await fetch(`${baseUrl}/api/v1/health/live`);
        assert.equal(live.status, 200);
        const unsupported = await fetch(`${baseUrl}/api/v1/health/live`, { method: "HEAD" });
        assert.equal(unsupported.status, 405);

        const adminLogin = await request("/customers/session", undefined, {
          method: "POST",
          json: { email: "vercel-admin@example.test" },
        });
        assert.equal(adminLogin.response.status, 202);
        const adminToken = tokenQueue.shift();
        assert.ok(adminToken, "Vercel local-test email should capture the admin magic link");
        const adminVerified = await request("/customers/session/verify", undefined, {
          method: "POST",
          json: { token: adminToken },
        });
        assert.equal(adminVerified.response.status, 200);
        const adminCookies = adminVerified.response.headers.getSetCookie()
          .map((value) => value.split(";", 1)[0]);
        const adminCsrf = adminCookies.find((value) => value.startsWith("crushify_csrf="))
          ?.split("=", 2)[1];
        assert.ok(adminCsrf);
        const adminSession = { cookies: adminCookies, csrf: adminCsrf };
        assert.equal((await request("/admin/operations", adminSession)).response.status, 200);

        await runDatabaseContract({
          request,
          resetRateLimits: async () => {
            await migrationClient.execute("DELETE FROM auth_rate_limits");
          },
          getMagicToken: async () => {
            const token = tokenQueue.shift();
            assert.ok(token, "Vercel local-test email should capture a magic link token");
            return token;
          },
          label: "Vercel Node adapter + Turso local file + mock storage",
        });
      } finally {
        console.info = originalInfo;
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const [name, value] of originalEnvironment) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      migrationClient.close();
      if (process.platform === "win32") {
        const cleanup = spawn(
          process.execPath,
          [
            "-e",
            "const fs=require('node:fs');setTimeout(()=>fs.rmSync(process.argv[1],{recursive:true,force:true}),3000)",
            directory,
          ],
          { detached: true, stdio: "ignore", windowsHide: true },
        );
        cleanup.unref();
      } else {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

  it("maps Turso connection errors to a safe 503 and retries a failed initialization", async () => {
    let attempts = 0;
    const handler = createVercelApiHandler({
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: "file:local-test.db",
      STORAGE_PROVIDER: "mock",
      LOCAL_TEST_MODE: "true",
      APP_ORIGIN: "https://crushify.test",
      VERCEL_ENV: "development",
    }, {
      async connectDatabase() {
        attempts++;
        throw new Error("connection failed with token secret-must-not-leak");
      },
    });
    const originalError = console.error;
    const logged: unknown[] = [];
    console.error = (...values: unknown[]) => logged.push(values);
    try {
      const first = await handler(new Request("https://crushify.test/api/v1/customers/me"));
      const second = await handler(new Request("https://crushify.test/api/v1/customers/me"));
      assert.equal(first.status, 503);
      assert.equal(second.status, 503);
      assert.equal((await first.text()).includes("secret-must-not-leak"), false);
      assert.equal(attempts, 2);
      assert.equal(JSON.stringify(logged).includes("secret-must-not-leak"), false);
    } finally {
      console.error = originalError;
    }
  });

  it("completes an isolated Production TEST order through verified fulfillment and publication", async () => {
    const client = createClient({ url: "file::memory:", intMode: "number" });
    const database = new TursoDatabaseAdapter(client);
    const now = new Date().toISOString();
    const customerId = randomBytes(16).toString("hex");
    const designId = crypto.randomUUID();
    const sessionToken = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(32).toString("hex");
    const email = "owner@example.test";
    const testSecret = "synthetic-production-test-secret".padEnd(64, "t");
    const bankAccount = "1234567890";
    const productionTestEnvironment = {
      DATABASE_PROVIDER: "turso",
      TURSO_DATABASE_URL: productionTursoUrl,
      TURSO_AUTH_TOKEN: "synthetic-production-token",
      ENVIRONMENT: "production",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "crushify.test",
      PRODUCTION_TEST_MODE_ENABLED: "true",
      PRODUCTION_TEST_ALLOWED_EMAILS: email,
      PRODUCTION_TEST_SEPAY_WEBHOOK_SECRET: testSecret,
      PRODUCTION_TEST_SEPAY_BANK_CODE: "MB",
      PRODUCTION_TEST_SEPAY_BANK_ACCOUNT: bankAccount,
      PRODUCTION_TEST_SEPAY_ACCOUNT_NAME: "Crushify Test",
      ADMIN_EMAILS: email,
    };
    const handler = createVercelApiHandler(productionTestEnvironment, {
      async connectDatabase(environment) {
        assert.equal(environment.TURSO_DATABASE_URL, productionTursoUrl);
        assert.equal(environment.TURSO_STAGING_DATABASE_URL, undefined);
        return { database, close: () => undefined };
      },
    });

    try {
      await client.execute("PRAGMA foreign_keys = ON");
      const migrations = await loadMigrations();
      assert.deepEqual(await applyMigrations(client, migrations),
        migrations.map((migration) => migration.version));
      const template = await client.execute(
        "SELECT default_data_json FROM template_versions WHERE template_id = 'our-universe' AND schema_version = 1",
      );
      assert.equal(template.rows.length, 1);
      const data = String(template.rows[0].default_data_json);
      const validUntil = "2100-01-01T00:00:00.000Z";
      await client.batch([
        {
          sql: `INSERT INTO customers (
            id, email, email_normalized, status, email_verified_at, created_at, updated_at
          ) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)`,
          args: [customerId, email, email, now, now, now],
        },
        {
          sql: `INSERT INTO designs (
            id, customer_id, template_id, schema_version, data_json, revision, status, created_at, updated_at
          ) VALUES (?, ?, 'our-universe', 1, ?, 1, 'DRAFT', ?, ?)`,
          args: [designId, customerId, data, now, now],
        },
        {
          sql: `INSERT INTO design_revisions (design_id, revision, data_json, created_at)
            VALUES (?, 1, ?, ?)`,
          args: [designId, data, now],
        },
        {
          sql: `INSERT INTO customer_sessions (
            id, customer_id, token_hash, csrf_token_hash, expires_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          args: [
            randomBytes(16).toString("hex"),
            customerId,
            createHash("sha256").update(sessionToken).digest("hex"),
            createHash("sha256").update(csrfToken).digest("hex"),
            validUntil,
            now,
          ],
        },
      ]);

      const sessionCookie = `crushify_session=${sessionToken}; crushify_csrf=${csrfToken}`;
      const api = async (path: string, method = "GET", json?: unknown, extraHeaders?: HeadersInit) => {
        const headers = new Headers(extraHeaders);
        headers.set("Cookie", sessionCookie);
        if (method !== "GET") {
          headers.set("Origin", "https://crushify.test");
          headers.set("X-CSRF-Token", csrfToken);
        }
        if (json !== undefined) headers.set("Content-Type", "application/json");
        return handler(new Request(`https://crushify.test/api/v1${path}`, {
          method,
          headers,
          body: json === undefined ? undefined : JSON.stringify(json),
        }));
      };

      const idempotencyKey = randomBytes(16).toString("hex");
      const requestOrder = () => api("/orders", "POST", {
        design_id: designId,
        duration_type: "monthly",
        hosting_months: 1,
        asset_consents: [],
      }, { "Idempotency-Key": idempotencyKey });
      const checkout = await requestOrder();
      assert.equal(checkout.status, 201, await checkout.clone().text());
      const testOrder = await checkout.json() as {
        order_id: string;
        status: string;
        total_minor: number;
        test_mode: boolean;
        payment: {
          reference: string;
          test_mode: boolean;
          instructions: unknown;
          qr_url: string | null;
          test_instructions: {
            method: string;
            amount_minor: number;
            currency: string;
            reference: string;
          } | null;
        };
      };
      assert.equal(testOrder.status, "AWAITING_PAYMENT");
      assert.equal(testOrder.test_mode, true);
      assert.equal(testOrder.payment.test_mode, true);
      assert.equal(testOrder.payment.instructions, null);
      assert.equal(testOrder.payment.qr_url, null);
      assert.deepEqual(testOrder.payment.test_instructions, {
        method: "sepay-dashboard-simulation",
        amount_minor: testOrder.total_minor,
        currency: "VND",
        reference: testOrder.payment.reference,
      });
      const duplicateCheckout = await requestOrder();
      assert.equal(duplicateCheckout.status, 200);
      assert.equal((await duplicateCheckout.json() as { order_id: string }).order_id, testOrder.order_id);
      const orderCount = await client.execute(
        "SELECT COUNT(*) AS count FROM orders WHERE customer_id = ?",
        [customerId],
      );
      assert.equal(Number(orderCount.rows[0].count), 1);
      const orderClassification = await client.execute(
        "SELECT is_test_order FROM orders WHERE id = ?",
        [testOrder.order_id],
      );
      assert.equal(Number(orderClassification.rows[0].is_test_order), 1);

      const webhook = async (
        eventId: string,
        code: string,
        secret: string,
      ) => {
        const body = JSON.stringify({
          id: eventId,
          accountNumber: bankAccount,
          code,
          transferType: "in",
          transferAmount: testOrder.total_minor,
        });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = createHmac("sha256", secret)
          .update(`${timestamp}.${body}`)
          .digest("hex");
        return handler(new Request("https://crushify.test/api/v1/payments/sepay/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-SePay-Timestamp": timestamp,
            "X-SePay-Signature": `sha256=${signature}`,
          },
          body,
        }));
      };

      const ordinaryOrderId = randomBytes(16).toString("hex");
      const ordinaryPaymentId = randomBytes(16).toString("hex");
      const ordinaryPaymentReference = `CRP${randomBytes(8).toString("hex").toUpperCase()}`;
      const ordinaryOrderReference = `CRF${randomBytes(8).toString("hex").toUpperCase()}`;
      const ordinaryAmount = 50_000;
      await client.batch([
        {
          sql: `INSERT INTO orders (
            id, customer_id, order_type, status, currency, subtotal_minor, discount_minor,
            total_minor, design_id, idempotency_key, created_at, updated_at, expires_at,
            order_reference, design_revision, request_hash, payment_review_required
          ) VALUES (?, ?, 'SELF_SERVICE', 'AWAITING_PAYMENT', 'VND', ?, 0, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0)`,
          args: [
            ordinaryOrderId,
            customerId,
            ordinaryAmount,
            ordinaryAmount,
            designId,
            randomBytes(16).toString("hex"),
            now,
            now,
            validUntil,
            ordinaryOrderReference,
            "a".repeat(64),
          ],
        },
        {
          sql: `INSERT INTO payments (
            id, order_id, provider, status, amount_minor, currency, idempotency_key,
            created_at, updated_at, payment_reference, review_required
          ) VALUES (?, ?, 'SEPAY', 'PENDING', ?, 'VND', ?, ?, ?, ?, 0)`,
          args: [
            ordinaryPaymentId,
            ordinaryOrderId,
            ordinaryAmount,
            `ordinary:${ordinaryOrderId}`,
            now,
            now,
            ordinaryPaymentReference,
          ],
        },
      ]);
      const operationsAfterOrdinaryOrder = await api("/admin/operations");
      assert.equal(operationsAfterOrdinaryOrder.status, 200);
      const separatedOperations = await operationsAfterOrdinaryOrder.json() as {
        orders: Array<{ id: string; payment_environment: string }>;
      };
      assert.equal(
        separatedOperations.orders.find((row) => row.id === ordinaryOrderId)?.payment_environment,
        "NORMAL",
      );
      assert.equal(
        separatedOperations.orders.find((row) => row.id === testOrder.order_id)?.payment_environment,
        "TEST ONLY — NO REAL PAYMENT",
      );
      const liveSignedEvent = await webhook("live-signed-test-event", ordinaryPaymentReference,
        "synthetic-live-only-secret".padEnd(64, "l"));
      assert.equal(liveSignedEvent.status, 401);
      const testEventForOrdinaryOrder = await webhook(
        "test-event-for-ordinary-order",
        ordinaryPaymentReference,
        testSecret,
      );
      assert.equal(testEventForOrdinaryOrder.status, 200);
      const reviewedWebhook = await client.execute(
        `SELECT outcome, raw_payload, payload_hash, provider_transaction_id, actual_amount_minor, review_reason
         FROM payment_webhook_events WHERE provider = 'SEPAY' AND event_id = ?`,
        ["test-event-for-ordinary-order"],
      );
      assert.equal(reviewedWebhook.rows[0].outcome, "MANUAL_REVIEW");
      assert.equal(reviewedWebhook.rows[0].raw_payload, "{}");
      assert.match(String(reviewedWebhook.rows[0].payload_hash), /^[0-9a-f]{64}$/);
      assert.equal(reviewedWebhook.rows[0].provider_transaction_id, "test-event-for-ordinary-order");
      assert.equal(Number(reviewedWebhook.rows[0].actual_amount_minor), testOrder.total_minor);
      assert.match(
        String(reviewedWebhook.rows[0].review_reason),
        /No order matches this payment reference; payment_reference=CRP[A-F0-9]{16}/,
      );
      const ordinaryPayment = await client.execute(
        `SELECT o.status AS order_status, p.status AS payment_status
         FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = ?`,
        [ordinaryOrderId],
      );
      assert.equal(ordinaryPayment.rows[0].order_status, "AWAITING_PAYMENT");
      assert.equal(ordinaryPayment.rows[0].payment_status, "PENDING");
      assert.equal(await client.execute(
        "SELECT COUNT(*) AS count FROM fulfillment_jobs WHERE order_id = ?",
        [ordinaryOrderId],
      ).then((result) => Number(result.rows[0].count)), 0);

      const verifiedTestEvent = await webhook("verified-test-event", testOrder.payment.reference, testSecret);
      assert.equal(verifiedTestEvent.status, 200);
      const duplicateWebhook = await webhook("verified-test-event", testOrder.payment.reference, testSecret);
      assert.equal(duplicateWebhook.status, 200);
      const settled = await client.execute(
        `SELECT o.status AS order_status, o.is_test_order, p.status AS payment_status,
                job.status AS fulfillment_status
         FROM orders o JOIN payments p ON p.order_id = o.id
         JOIN fulfillment_jobs job ON job.order_id = o.id WHERE o.id = ?`,
        [testOrder.order_id],
      );
      assert.equal(settled.rows[0].order_status, "FULFILLED");
      assert.equal(Number(settled.rows[0].is_test_order), 1);
      assert.equal(settled.rows[0].payment_status, "SUCCEEDED");
      assert.equal(settled.rows[0].fulfillment_status, "COMPLETED");
      const completedWebhook = await client.execute(
        `SELECT outcome, raw_payload, payload_hash, provider_transaction_id
         FROM payment_webhook_events WHERE provider = 'SEPAY' AND event_id = ?`,
        ["verified-test-event"],
      );
      assert.equal(completedWebhook.rows[0].outcome, "PROCESSED");
      assert.equal(completedWebhook.rows[0].raw_payload, "{}");
      assert.match(String(completedWebhook.rows[0].payload_hash), /^[0-9a-f]{64}$/);
      assert.equal(completedWebhook.rows[0].provider_transaction_id, "verified-test-event");
      const completedOrderList = await api("/orders");
      assert.equal(completedOrderList.status, 200);
      const completedOrders = await completedOrderList.json() as {
        orders: Array<{ order_id: string; payment: { test_instructions: unknown } }>;
      };
      assert.equal(
        completedOrders.orders.find((row) => row.order_id === testOrder.order_id)
          ?.payment.test_instructions,
        null,
      );
      const publicationCount = await client.execute(
        "SELECT COUNT(*) AS count FROM publications WHERE order_id = ?",
        [testOrder.order_id],
      );
      assert.equal(Number(publicationCount.rows[0].count), 1);

      const websites = await api("/publications");
      assert.equal(websites.status, 200);
      const websiteList = await websites.json() as {
        websites: Array<{ order_id: string; test_mode: boolean; publication_id: string }>;
      };
      const website = websiteList.websites.find((item) => item.order_id === testOrder.order_id);
      assert.ok(website);
      assert.equal(website.test_mode, true);
      const currentPublication = await api(`/publications/${website.publication_id}`);
      assert.equal(currentPublication.status, 200);
      const publicationData = await currentPublication.json() as { status: string; url: string };
      assert.equal(publicationData.status, "PUBLISHED");
      assert.match(publicationData.url, /^https:\/\/crushify\.test\/p\//);

      const operationsResponse = await api("/admin/operations");
      assert.equal(operationsResponse.status, 200);
      const operations = await operationsResponse.json() as {
        orders: Array<{ id: string; payment_environment: string }>;
        payments: Array<{ order_id: string; payment_environment: string }>;
        fulfillment_jobs: Array<{ order_id: string; payment_environment: string }>;
        publications: Array<{ order_id: string; payment_environment: string }>;
      };
      assert.equal(
        operations.orders.find((row) => row.id === testOrder.order_id)?.payment_environment,
        "TEST ONLY — NO REAL PAYMENT",
      );
      assert.equal(
        operations.payments.find((row) => row.order_id === testOrder.order_id)?.payment_environment,
        "TEST ONLY — NO REAL PAYMENT",
      );
      assert.equal(
        operations.fulfillment_jobs.find((row) => row.order_id === testOrder.order_id)?.payment_environment,
        "TEST ONLY — NO REAL PAYMENT",
      );
      assert.equal(
        operations.publications.find((row) => row.order_id === testOrder.order_id)?.payment_environment,
        "TEST ONLY — NO REAL PAYMENT",
      );

      const ordinaryFulfillmentOrderId = randomBytes(16).toString("hex");
      const ordinaryFulfillmentPaymentId = randomBytes(16).toString("hex");
      const ordinaryTransactionId = "synthetic-ordinary-settlement";
      const ordinaryPayloadHash = "b".repeat(64);
      await client.batch([
        {
          sql: `UPDATE orders SET status = 'PAID', paid_at = ?, updated_at = ? WHERE id = ?`,
          args: [now, now, ordinaryOrderId],
        },
        {
          sql: `UPDATE payments SET status = 'SUCCEEDED', provider_payment_id = ?,
            succeeded_at = ?, updated_at = ? WHERE id = ?`,
          args: [ordinaryTransactionId, now, now, ordinaryPaymentId],
        },
        {
          sql: `INSERT INTO payment_webhook_events (
            id, provider, event_id, payload_hash, received_at, processed_at, outcome,
            raw_payload, provider_transaction_id, order_reference,
            expected_amount_minor, actual_amount_minor
          ) VALUES (?, 'SEPAY', ?, ?, ?, ?, 'PROCESSED', '{}', ?, ?, ?, ?)`,
          args: [
            randomBytes(16).toString("hex"),
            ordinaryTransactionId,
            ordinaryPayloadHash,
            now,
            now,
            ordinaryTransactionId,
            ordinaryOrderReference,
            ordinaryAmount,
            ordinaryAmount,
          ],
        },
        {
          sql: `INSERT INTO payment_settlement_evidence (
            id, payment_id, provider, evidence_source, source_transaction_id,
            amount_minor, currency, verified_at, payload_hash, status, created_at
          ) VALUES (?, ?, 'SEPAY', 'SEPAY_WEBHOOK', ?, ?, 'VND', ?, ?, 'VERIFIED', ?)`,
          args: [
            randomBytes(16).toString("hex"),
            ordinaryPaymentId,
            ordinaryTransactionId,
            ordinaryAmount,
            now,
            ordinaryPayloadHash,
            now,
          ],
        },
        {
          sql: `INSERT INTO fulfillment_jobs (id, order_id, status, created_at, updated_at)
            VALUES (?, ?, 'PENDING', ?, ?)`,
          args: [ordinaryFulfillmentOrderId, ordinaryOrderId, now, now],
        },
      ]);
      const directTestEnvironment = {
        DB: database,
        ENVIRONMENT: "production",
        PRODUCTION_TEST_MODE_ENABLED: "true",
        PRODUCTION_TEST_ALLOWED_EMAILS: email,
        PAYMENT_MODE: "sepay-test",
        SEPAY_WEBHOOK_SECRET: testSecret,
        SEPAY_BANK_CODE: "MB",
        SEPAY_BANK_ACCOUNT: bankAccount,
      } as Parameters<typeof handleFulfillmentForOrder>[0];
      const ordinaryFulfillment = await handleFulfillmentForOrder(
        directTestEnvironment,
        ordinaryOrderId,
      );
      assert.equal(ordinaryFulfillment.completed, false);
      const ordinaryPublication = await client.execute(
        "SELECT COUNT(*) AS count FROM publications WHERE order_id = ?",
        [ordinaryOrderId],
      );
      assert.equal(Number(ordinaryPublication.rows[0].count), 0);
    } finally {
      client.close();
    }
  });

  it("bounds and times out incoming Node request bodies", async () => {
    const validBody = ReadableRequest([Buffer.from("safe")]);
    assert.equal(Buffer.from(await readVercelRequestBody(validBody, 8)).toString(), "safe");

    const oversized = ReadableRequest([Buffer.alloc(9)]);
    await assert.rejects(readVercelRequestBody(oversized, 8), /too large/);

    const stalled = ReadableRequest([]);
    try {
      await assert.rejects(readVercelRequestBody(stalled, 8, 10), /timed out/);
    } finally {
      stalled.destroy();
    }
  });
});

function ReadableRequest(chunks: Buffer[]): IncomingMessage {
  const request = new PassThrough();
  queueMicrotask(() => {
    for (const chunk of chunks) request.write(chunk);
    if (chunks.length > 0) request.end();
  });
  return request as IncomingMessage;
}
