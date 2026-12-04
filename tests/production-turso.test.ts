import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient, type Client } from "@libsql/client";
import {
  applyMigrations,
  type SqlMigration,
} from "../src/database/migrations.ts";
import { CRUSHIFY_PRODUCTION_TURSO_HOSTNAME } from "../src/database/turso-identity.ts";
import {
  PRODUCTION_APPLY_CONFIRMATION,
  PRODUCTION_DATABASE_NAME,
  ProductionMigrationError,
  runProductionMigration,
  validateProductionMigrationSet,
  type ProductionMigrationDependencies,
  type ProductionMigrationEnvironment,
  type ProductionMigrationOptions,
} from "../scripts/production-turso.ts";

const productionHostname = CRUSHIFY_PRODUCTION_TURSO_HOSTNAME;
const remoteUrl = `libsql://${productionHostname}`;

async function loadMigrations(): Promise<SqlMigration[]> {
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
  const files = (await readdir(directory))
    .filter((file) => file.toLowerCase().endsWith(".sql"))
    .sort();
  return Promise.all(files.map(async (file) => {
    const match = file.match(/^(\d{4})_([a-z0-9_-]+)\.sql$/i);
    if (!match) throw new Error("Invalid migration filename in test fixture");
    return {
      version: Number(match[1]),
      name: match[2],
      sql: await readFile(join(directory, file), "utf8"),
    };
  }));
}

function productionEnvironment(
  overrides: ProductionMigrationEnvironment = {},
): ProductionMigrationEnvironment {
  return {
    DATABASE_PROVIDER: "turso",
    ENVIRONMENT: "production",
    CRUSHIFY_MIGRATION_ENV: "production",
    CRUSHIFY_PRODUCTION_HOST_CONFIRM: productionHostname,
    TURSO_DATABASE_URL: remoteUrl,
    TURSO_AUTH_TOKEN: "test-only-token",
    ...overrides,
  };
}

function keepClientOpen(client: Client): Client {
  return new Proxy(client, {
    get(target, property) {
      if (property === "close") return () => {};
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function failOnceAfterCommittedTransaction(client: Client): Client {
  let shouldFail = true;
  return new Proxy(client, {
    get(target, property) {
      if (property === "close") return () => {};
      if (property === "transaction") {
        return async (mode: "read" | "write") => {
          const transaction = await target.transaction(mode);
          return new Proxy(transaction, {
            get(transactionTarget, transactionProperty) {
              if (transactionProperty === "commit") {
                return async () => {
                  const commit = transactionTarget.commit.bind(transactionTarget);
                  await commit();
                  if (shouldFail) {
                    shouldFail = false;
                    throw new Error("Injected lost commit acknowledgement");
                  }
                };
              }
              const value = Reflect.get(
                transactionTarget,
                transactionProperty,
                transactionTarget,
              );
              return typeof value === "function" ? value.bind(transactionTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function dependencies(
  client: Client,
  onProductionConnect?: (url: string) => void,
  migrations?: SqlMigration[],
): ProductionMigrationDependencies {
  return {
    createProductionClient: (config) => {
      onProductionConnect?.(config.url);
      return keepClientOpen(client);
    },
    createSchemaClient: () => createClient({ url: "file::memory:", intMode: "number" }),
    ...(migrations ? { migrations } : {}),
  };
}

function options(
  mode: ProductionMigrationOptions["mode"] = "preflight",
  extra: Partial<ProductionMigrationOptions> = {},
): ProductionMigrationOptions {
  return {
    mode,
    confirmDatabase: PRODUCTION_DATABASE_NAME,
    ...(mode === "apply" ? { confirmApply: PRODUCTION_APPLY_CONFIRMATION } : {}),
    ...extra,
  };
}

async function expectProductionError(
  operation: Promise<unknown>,
  code: string,
): Promise<void> {
  await assert.rejects(operation, (error: unknown) =>
    error instanceof ProductionMigrationError && error.code === code
  );
}

describe("Production Turso migration safety", () => {
  it("fails closed before creating a client for an unconfirmed or wrong target", async () => {
    let connectionAttempts = 0;
    const createProductionClient = () => {
      connectionAttempts += 1;
      return createClient({ url: "file::memory:", intMode: "number" });
    };
    const deps = { createProductionClient };

    await expectProductionError(
      runProductionMigration(
        productionEnvironment(),
        { mode: "preflight", confirmDatabase: "crushify-preview" },
        deps,
      ),
      "PRODUCTION_DATABASE_CONFIRMATION_REQUIRED",
    );
    for (const hostname of [
      "crushify-preview-crushify.aws-ap-southeast-1.turso.io",
      "crushify-staging-test-org.turso.io",
      "crushify-production-other-org.turso.io",
      "crushify-production-ltdc9divine.aws-us-east-1.turso.io",
    ]) {
      await expectProductionError(
        runProductionMigration(
          productionEnvironment({
            TURSO_DATABASE_URL: `libsql://${hostname}`,
            CRUSHIFY_PRODUCTION_HOST_CONFIRM: hostname,
          }),
          options(),
          deps,
        ),
        "PRODUCTION_DATABASE_HOSTNAME_MISMATCH",
      );
    }
    assert.equal(connectionAttempts, 0);
  });

  it("rejects missing credentials, the wrong environment, and Preview settings", async () => {
    const noConnect: ProductionMigrationDependencies = {
      createProductionClient: () => {
        throw new Error("A guarded test unexpectedly requested a client");
      },
    };

    await expectProductionError(
      runProductionMigration(
        productionEnvironment({ TURSO_AUTH_TOKEN: undefined }),
        options(),
        noConnect,
      ),
      "PRODUCTION_CREDENTIALS_OR_HOST_CONFIRMATION_MISSING",
    );
    await expectProductionError(
      runProductionMigration(
        productionEnvironment({ ENVIRONMENT: "staging" }),
        options(),
        noConnect,
      ),
      "PRODUCTION_ENVIRONMENT_CONFIRMATION_REQUIRED",
    );
    await expectProductionError(
      runProductionMigration(
        productionEnvironment({ TURSO_STAGING_AUTH_TOKEN: "preview-only-test-value" }),
        options(),
        noConnect,
      ),
      "PREVIEW_OR_LOCAL_ENVIRONMENT_SETTING_PRESENT",
    );
  });

  it("reports an empty database without leaving application schema behind", async () => {
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      const report = await runProductionMigration(
        productionEnvironment(),
        options(),
        dependencies(client),
      );
      assert.equal(report.state, "EMPTY");
      assert.equal(report.appliedCount, 0);
      assert.equal(report.pendingVersions.length, 25);
      assert.equal(report.schemaObjectCount, 0);
      assert.equal(report.foreignKeys, "ENABLED_AND_VALID");
      const objects = await client.execute(
        "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
      );
      assert.equal(objects.rows.length, 0);
      const serialized = JSON.stringify(report);
      assert.ok(!serialized.includes("test-only-token"));
      assert.ok(!serialized.includes(productionHostname));
      assert.ok(!serialized.includes(remoteUrl));
    } finally {
      client.close();
    }
  });

  it("stops on untracked schema, including an empty migration ledger", async () => {
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await client.execute("CREATE TABLE preexisting_data (id TEXT PRIMARY KEY)");
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options(),
          dependencies(client),
        ),
        "DATABASE_HAS_UNTRACKED_SCHEMA",
      );
    } finally {
      client.close();
    }

    const emptyLedgerClient = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await emptyLedgerClient.execute(`CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )`);
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options(),
          dependencies(emptyLedgerClient),
        ),
        "DATABASE_MIGRATION_LEDGER_EMPTY",
      );
    } finally {
      emptyLedgerClient.close();
    }
  });

  it("validates migration gaps, duplicates, and the pinned source count", async () => {
    const migrations = await loadMigrations();
    assert.throws(
      () => validateProductionMigrationSet(migrations.slice(1)),
      (error: unknown) =>
        error instanceof ProductionMigrationError &&
        error.code === "SOURCE_MIGRATION_COUNT_MISMATCH",
    );
    const duplicate = [...migrations];
    duplicate[1] = { ...duplicate[1], version: duplicate[0].version };
    assert.throws(
      () => validateProductionMigrationSet(duplicate),
      (error: unknown) =>
        error instanceof ProductionMigrationError &&
        error.code === "SOURCE_MIGRATION_METADATA_INVALID",
    );
    const missingVersion = [...migrations];
    missingVersion[1] = { ...missingVersion[1], version: missingVersion[1].version + 1 };
    assert.throws(
      () => validateProductionMigrationSet(missingVersion),
      (error: unknown) =>
        error instanceof ProductionMigrationError &&
        error.code === "SOURCE_MIGRATION_SEQUENCE_INVALID",
    );
  });

  it("rejects ledger sequence, name, and checksum conflicts", async () => {
    const migrations = await loadMigrations();
    const scenarios: Array<{
      mutate: (client: Client) => Promise<void>;
      code: string;
      versions: number;
    }> = [
      {
        mutate: async (client) => {
          await client.execute("DELETE FROM schema_migrations WHERE version = 1");
        },
        code: "DATABASE_MIGRATION_LEDGER_SEQUENCE_INVALID",
        versions: 2,
      },
      {
        mutate: async (client) => {
          await client.execute("UPDATE schema_migrations SET name = 'altered' WHERE version = 1");
        },
        code: "DATABASE_MIGRATION_NAME_MISMATCH",
        versions: 1,
      },
      {
        mutate: async (client) => {
          await client.execute("UPDATE schema_migrations SET checksum = 'altered' WHERE version = 1");
        },
        code: "DATABASE_MIGRATION_CHECKSUM_MISMATCH",
        versions: 1,
      },
    ];

    for (const scenario of scenarios) {
      const client = createClient({ url: "file::memory:", intMode: "number" });
      try {
        await applyMigrations(client, migrations.slice(0, scenario.versions));
        await scenario.mutate(client);
        await expectProductionError(
          runProductionMigration(
            productionEnvironment(),
            options(),
            dependencies(client),
          ),
          scenario.code,
        );
      } finally {
        client.close();
      }
    }
  });

  it("rejects schema mismatches and foreign-key violations", async () => {
    const migrations = await loadMigrations();
    const schemaMismatchClient = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await applyMigrations(schemaMismatchClient, migrations);
      await schemaMismatchClient.execute("CREATE TABLE untracked_extra (id TEXT PRIMARY KEY)");
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options(),
          dependencies(schemaMismatchClient),
        ),
        "DATABASE_SCHEMA_OBJECT_UNEXPECTED",
      );
    } finally {
      schemaMismatchClient.close();
    }

    const foreignKeyClient = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await applyMigrations(foreignKeyClient, migrations);
      await foreignKeyClient.execute("PRAGMA foreign_keys = OFF");
      await foreignKeyClient.execute(
        "CREATE TABLE fk_probe_child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES fk_probe_parent(id))",
      );
      await foreignKeyClient.execute(
        "CREATE TABLE fk_probe_parent (id INTEGER PRIMARY KEY)",
      );
      await foreignKeyClient.execute(
        "INSERT INTO fk_probe_child (id, parent_id) VALUES (1, 999)",
      );
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options(),
          dependencies(foreignKeyClient),
        ),
        "DATABASE_FOREIGN_KEY_VIOLATIONS",
      );
    } finally {
      foreignKeyClient.close();
    }
  });

  it("applies all 25 migrations, verifies the final schema, and does not reapply", async () => {
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      const report = await runProductionMigration(
        productionEnvironment(),
        options("apply"),
        dependencies(client),
      );
      assert.equal(report.state, "APPLIED");
      assert.deepEqual(report.appliedThisRun, Array.from({ length: 25 }, (_, i) => i + 1));
      assert.equal(report.appliedCount, 25);
      assert.equal(report.pendingVersions.length, 0);

      const repeat = await runProductionMigration(
        productionEnvironment(),
        options("apply"),
        dependencies(client),
      );
      assert.equal(repeat.state, "UP_TO_DATE");
      assert.deepEqual(repeat.appliedThisRun, []);
      assert.equal(repeat.ledger.length, 25);
    } finally {
      client.close();
    }
  });

  it("requires explicit resume version and resumes a valid partial ledger", async () => {
    const migrations = await loadMigrations();
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await applyMigrations(client, migrations.slice(0, 7));
      const preflight = await runProductionMigration(
        productionEnvironment(),
        options(),
        dependencies(client),
      );
      assert.equal(preflight.state, "PARTIAL");
      assert.equal(preflight.appliedCount, 7);
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options("apply"),
          dependencies(client),
        ),
        "PRODUCTION_RESUME_CONFIRMATION_REQUIRED",
      );

      const resumed = await runProductionMigration(
        productionEnvironment(),
        options("apply", { confirmResumeFrom: 8 }),
        dependencies(client),
      );
      assert.equal(resumed.state, "APPLIED");
      assert.deepEqual(resumed.appliedThisRun, Array.from({ length: 18 }, (_, i) => i + 8));
      assert.equal(resumed.appliedCount, 25);
    } finally {
      client.close();
    }
  });

  it("reports an uncertain commit and safely resumes from the confirmed ledger", async () => {
    const migrations = await loadMigrations();
    const client = createClient({ url: "file::memory:", intMode: "number" });
    const interruptedDependencies: ProductionMigrationDependencies = {
      ...dependencies(client, undefined, migrations),
      createProductionClient: () => failOnceAfterCommittedTransaction(client),
    };
    try {
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options("apply"),
          interruptedDependencies,
        ),
        "MIGRATION_COMMIT_OUTCOME_UNKNOWN",
      );
      const firstLedger = await client.execute(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      assert.deepEqual(firstLedger.rows.map((row) => Number(row.version)), [1]);

      const resumed = await runProductionMigration(
        productionEnvironment(),
        options("apply", { confirmResumeFrom: 2 }),
        dependencies(client, undefined, migrations),
      );
      assert.equal(resumed.state, "APPLIED");
      assert.deepEqual(resumed.appliedThisRun, Array.from({ length: 24 }, (_, i) => i + 2));
      assert.equal(resumed.appliedCount, 25);
    } finally {
      client.close();
    }
  });

  it("rolls back a failed migration without losing prior ledger commits", async () => {
    const migrations = await loadMigrations();
    const brokenMigrations = [...migrations];
    brokenMigrations[1] = {
      ...brokenMigrations[1],
      sql: "CREATE TABLE migration_two_partial (id TEXT PRIMARY KEY); INSERT INTO missing_table VALUES (1);",
    };
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await assert.rejects(runProductionMigration(
        productionEnvironment(),
        options("apply"),
        dependencies(client, undefined, brokenMigrations),
      ));
      const ledger = await client.execute(
        "SELECT version FROM schema_migrations ORDER BY version",
      );
      assert.deepEqual(ledger.rows.map((row) => Number(row.version)), [1]);
      const failedTable = await client.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migration_two_partial'",
      );
      assert.equal(failedTable.rows.length, 0);

      const resumed = await runProductionMigration(
        productionEnvironment(),
        options("apply", { confirmResumeFrom: 2 }),
        dependencies(client, undefined, migrations),
      );
      assert.equal(resumed.state, "APPLIED");
      assert.equal(resumed.appliedCount, 25);
    } finally {
      client.close();
    }
  });

  it("requires the exact Production apply confirmation", async () => {
    const client = createClient({ url: "file::memory:", intMode: "number" });
    try {
      await expectProductionError(
        runProductionMigration(
          productionEnvironment(),
          options("apply", { confirmApply: "yes" }),
          dependencies(client),
        ),
        "PRODUCTION_APPLY_CONFIRMATION_REQUIRED",
      );
    } finally {
      client.close();
    }
  });
});
