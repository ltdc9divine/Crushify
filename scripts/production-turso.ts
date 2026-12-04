import { readdir, readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Client, type Config } from "@libsql/client";
import {
  applyMigrations,
  migrationChecksum,
  MigrationCommitOutcomeUnknownError,
  MigrationRollbackOutcomeUnknownError,
  MigrationTransactionCleanupError,
  type SqlMigration,
} from "../src/database/migrations.ts";
import { CRUSHIFY_PRODUCTION_TURSO_HOSTNAME } from "../src/database/turso-identity.ts";
import { createTursoClient } from "../src/database/turso.ts";

export const PRODUCTION_DATABASE_NAME = "crushify-production";
export const PRODUCTION_MIGRATION_COUNT = 25;
export const PRODUCTION_APPLY_CONFIRMATION = "APPLY_SCHEMA_TO_crushify-production";

export interface ProductionMigrationEnvironment {
  DATABASE_PROVIDER?: string;
  ENVIRONMENT?: string;
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  CRUSHIFY_PRODUCTION_HOST_CONFIRM?: string;
  CRUSHIFY_MIGRATION_ENV?: string;
  [name: string]: string | undefined;
}

export interface ProductionMigrationOptions {
  mode: "preflight" | "apply";
  confirmDatabase?: string;
  confirmApply?: string;
  confirmResumeFrom?: number;
}

export interface ProductionMigrationDependencies {
  createProductionClient?: (config: Config) => Client;
  createSchemaClient?: () => Client;
  migrations?: SqlMigration[];
}

export interface ProductionMigrationReport {
  operation: "preflight" | "apply";
  target: typeof PRODUCTION_DATABASE_NAME;
  state: "EMPTY" | "PARTIAL" | "UP_TO_DATE" | "APPLIED";
  appliedCount: number;
  sourceMigrationCount: number;
  pendingVersions: number[];
  ledger: Array<{
    version: number;
    name: string;
    checksum: "MATCH";
  }>;
  schemaObjectCount: number;
  foreignKeys: "ENABLED_AND_VALID";
  appliedThisRun?: number[];
}

export class ProductionMigrationError extends Error {
  readonly code: string;
  readonly version?: number;

  constructor(code: string, version?: number) {
    super(code);
    this.name = "ProductionMigrationError";
    this.code = code;
    this.version = version;
  }
}

interface ProductionTarget {
  url: string;
  authToken: string;
}

interface LedgerEntry {
  version: number;
  name: string;
  checksum: string;
}

interface SchemaObject {
  type: string;
  name: string;
  sql: string | null;
}

interface InspectedDatabase {
  state: "EMPTY" | "PARTIAL" | "UP_TO_DATE";
  ledger: LedgerEntry[];
  schemaObjectCount: number;
}

const forbiddenEnvironmentNames = new Set([
  "VERCEL_ENV",
  "VERCEL_URL",
  "VERCEL_BRANCH_URL",
  "TURSO_SMOKE_TEST",
  "TURSO_CONFIRM_DATABASE",
  "TURSO_CONFIRM_GROUP",
  "TURSO_CONFIRM_HOSTNAME",
  "TURSO_CONFIRM_REGION",
  "TURSO_MIGRATE_CONFIRM",
  "CRUSHIFY_STAGING_PROFILE",
  "CRUSHIFY_LOCAL_STAGING_PREFLIGHT",
  "LOCAL_TEST_MODE",
  "LOCAL_TEST_CATALOG_OVERRIDE",
  "LOCAL_TEST_PRICING_POLICY",
]);

function fail(code: string, version?: number): never {
  throw new ProductionMigrationError(code, version);
}

function isForbiddenEnvironment(name: string): boolean {
  return forbiddenEnvironmentNames.has(name) ||
    name.startsWith("PREVIEW_") ||
    name.startsWith("TURSO_STAGING_") ||
    name.startsWith("CRUSHIFY_STAGING_") ||
    name.startsWith("LOCAL_TEST_");
}

function resolveProductionTarget(
  environment: ProductionMigrationEnvironment,
  options: ProductionMigrationOptions,
): ProductionTarget {
  if (options.confirmDatabase !== PRODUCTION_DATABASE_NAME) {
    fail("PRODUCTION_DATABASE_CONFIRMATION_REQUIRED");
  }
  if (environment.DATABASE_PROVIDER !== "turso") {
    fail("DATABASE_PROVIDER_MUST_BE_TURSO");
  }
  if (environment.ENVIRONMENT !== "production" ||
      environment.CRUSHIFY_MIGRATION_ENV !== "production") {
    fail("PRODUCTION_ENVIRONMENT_CONFIRMATION_REQUIRED");
  }
  for (const [name, value] of Object.entries(environment)) {
    if (value !== undefined && isForbiddenEnvironment(name)) {
      fail("PREVIEW_OR_LOCAL_ENVIRONMENT_SETTING_PRESENT");
    }
  }

  const urlValue = environment.TURSO_DATABASE_URL;
  const authToken = environment.TURSO_AUTH_TOKEN;
  const hostnameConfirmation = environment.CRUSHIFY_PRODUCTION_HOST_CONFIRM;
  if (!urlValue || !authToken || authToken.trim() !== authToken || !hostnameConfirmation) {
    fail("PRODUCTION_CREDENTIALS_OR_HOST_CONFIRMATION_MISSING");
  }

  let url: URL;
  try {
    url = new URL(urlValue);
  } catch {
    fail("PRODUCTION_DATABASE_URL_INVALID");
  }
  if (url.protocol !== "libsql:" || url.username || url.password ||
      url.port || url.search || url.hash ||
      (url.pathname !== "" && url.pathname !== "/") ||
      !url.hostname.endsWith(".turso.io")) {
    fail("PRODUCTION_DATABASE_URL_INVALID");
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname !== CRUSHIFY_PRODUCTION_TURSO_HOSTNAME ||
      hostname.includes("crushify-preview")) {
    fail("PRODUCTION_DATABASE_HOSTNAME_MISMATCH");
  }
  if (hostnameConfirmation.trim().toLowerCase() !== hostname) {
    fail("PRODUCTION_DATABASE_HOSTNAME_CONFIRMATION_MISMATCH");
  }
  return { url: urlValue, authToken };
}

export function validateProductionMigrationSet(
  migrations: SqlMigration[],
): SqlMigration[] {
  const ordered = [...migrations].sort((left, right) => left.version - right.version);
  if (ordered.length !== PRODUCTION_MIGRATION_COUNT) {
    fail("SOURCE_MIGRATION_COUNT_MISMATCH");
  }
  const seen = new Set<number>();
  for (const [index, migration] of ordered.entries()) {
    if (!Number.isSafeInteger(migration.version) || migration.version < 1 ||
        !/^[a-z0-9_-]+$/i.test(migration.name) || !migration.sql.trim() ||
        seen.has(migration.version)) {
      fail("SOURCE_MIGRATION_METADATA_INVALID", migration.version);
    }
    seen.add(migration.version);
    if (migration.version !== index + 1) {
      fail("SOURCE_MIGRATION_SEQUENCE_INVALID", migration.version);
    }
  }
  return ordered;
}

async function loadProductionMigrations(): Promise<SqlMigration[]> {
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
  const files = (await readdir(directory))
    .filter((file) => file.toLowerCase().endsWith(".sql"))
    .sort();
  const migrations = await Promise.all(files.map(async (file) => {
    const match = file.match(/^(\d{4})_([a-z0-9_-]+)\.sql$/i);
    if (!match) fail("SOURCE_MIGRATION_FILENAME_INVALID");
    return {
      version: Number(match[1]),
      name: match[2],
      sql: await readFile(join(directory, file), "utf8"),
    };
  }));
  return validateProductionMigrationSet(migrations);
}

function safeRowsToObjects(rows: Array<Record<string, unknown>>): SchemaObject[] {
  return rows.map((row) => ({
    type: String(row.type),
    name: String(row.name),
    sql: row.sql === null ? null : String(row.sql),
  }));
}

async function readSchemaObjects(client: Client): Promise<SchemaObject[]> {
  const result = await client.execute(
    `SELECT type, name, sql
     FROM sqlite_master
     WHERE type IN ('table', 'index', 'view', 'trigger')
       AND name NOT LIKE 'sqlite_%'
     ORDER BY type, name`,
  );
  return safeRowsToObjects(result.rows);
}

async function buildExpectedSchema(
  migrations: SqlMigration[],
  appliedCount: number,
  createSchemaClient: () => Client,
): Promise<SchemaObject[]> {
  const expectedClient = createSchemaClient();
  try {
    await applyMigrations(expectedClient, migrations.slice(0, appliedCount));
    return await readSchemaObjects(expectedClient);
  } finally {
    expectedClient.close();
  }
}

function schemaObjectKey(object: SchemaObject): string {
  return `${object.type}:${object.name}`;
}

function compareSchema(actual: SchemaObject[], expected: SchemaObject[]): void {
  const expectedByKey = new Map(expected.map((object) => [schemaObjectKey(object), object]));
  const actualByKey = new Map(actual.map((object) => [schemaObjectKey(object), object]));
  for (const [key, object] of expectedByKey) {
    const actualObject = actualByKey.get(key);
    if (!actualObject) fail("DATABASE_SCHEMA_OBJECT_MISSING");
    if (actualObject.sql !== object.sql) fail("DATABASE_SCHEMA_DEFINITION_MISMATCH");
  }
  if (actualByKey.size !== expectedByKey.size) {
    fail("DATABASE_SCHEMA_OBJECT_UNEXPECTED");
  }
}

async function inspectDatabase(
  client: Client,
  migrations: SqlMigration[],
  createSchemaClient: () => Client,
): Promise<InspectedDatabase> {
  await client.execute("SELECT 1 AS connectivity_check");
  await client.execute("PRAGMA foreign_keys = ON");
  const foreignKeys = await client.execute("PRAGMA foreign_keys");
  if (Number(foreignKeys.rows[0]?.foreign_keys) !== 1) {
    fail("DATABASE_FOREIGN_KEYS_NOT_ENABLED");
  }
  const violations = await client.execute("PRAGMA foreign_key_check");
  if (violations.rows.length > 0) {
    fail("DATABASE_FOREIGN_KEY_VIOLATIONS");
  }

  const actualSchema = await readSchemaObjects(client);
  const hasLedger = actualSchema.some((object) =>
    object.type === "table" && object.name === "schema_migrations"
  );
  if (!hasLedger) {
    if (actualSchema.length > 0) fail("DATABASE_HAS_UNTRACKED_SCHEMA");
    return {
      state: "EMPTY",
      ledger: [],
      schemaObjectCount: 0,
    };
  }

  const result = await client.execute(
    "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
  );
  if (result.rows.length === 0) fail("DATABASE_MIGRATION_LEDGER_EMPTY");
  const ledger = result.rows.map((row) => ({
    version: Number(row.version),
    name: String(row.name),
    checksum: String(row.checksum),
  }));
  for (const [index, entry] of ledger.entries()) {
    const migration = migrations[index];
    if (!Number.isSafeInteger(entry.version) || !migration ||
        entry.version !== index + 1 || migration.version !== entry.version) {
      fail("DATABASE_MIGRATION_LEDGER_SEQUENCE_INVALID", entry.version);
    }
    if (entry.name !== migration.name) {
      fail("DATABASE_MIGRATION_NAME_MISMATCH", entry.version);
    }
    if (entry.checksum !== migrationChecksum(migration.sql)) {
      fail("DATABASE_MIGRATION_CHECKSUM_MISMATCH", entry.version);
    }
  }
  const expectedSchema = await buildExpectedSchema(
    migrations,
    ledger.length,
    createSchemaClient,
  );
  compareSchema(actualSchema, expectedSchema);
  return {
    state: ledger.length === migrations.length ? "UP_TO_DATE" : "PARTIAL",
    ledger,
    schemaObjectCount: actualSchema.length,
  };
}

function createReport(
  operation: "preflight" | "apply",
  state: InspectedDatabase["state"] | "APPLIED",
  inspected: InspectedDatabase,
  migrations: SqlMigration[],
  appliedThisRun?: number[],
): ProductionMigrationReport {
  const appliedCount = inspected.ledger.length + (appliedThisRun?.length ?? 0);
  return {
    operation,
    target: PRODUCTION_DATABASE_NAME,
    state,
    appliedCount,
    sourceMigrationCount: migrations.length,
    pendingVersions: migrations
      .filter((migration) => migration.version > appliedCount)
      .map((migration) => migration.version),
    ledger: [
      ...inspected.ledger,
      ...(appliedThisRun ?? []).map((version) => ({
        version,
        name: migrations[version - 1].name,
        checksum: migrationChecksum(migrations[version - 1].sql),
      })),
    ].map(({ version, name }) => ({ version, name, checksum: "MATCH" as const })),
    schemaObjectCount: inspected.schemaObjectCount,
    foreignKeys: "ENABLED_AND_VALID",
    ...(appliedThisRun ? { appliedThisRun } : {}),
  };
}

export async function runProductionMigration(
  environment: ProductionMigrationEnvironment,
  options: ProductionMigrationOptions,
  dependencies: ProductionMigrationDependencies = {},
): Promise<ProductionMigrationReport> {
  const target = resolveProductionTarget(environment, options);
  const migrations = validateProductionMigrationSet(
    dependencies.migrations ?? await loadProductionMigrations(),
  );
  if (options.mode === "apply" && options.confirmApply !== PRODUCTION_APPLY_CONFIRMATION) {
    fail("PRODUCTION_APPLY_CONFIRMATION_REQUIRED");
  }

  const productionClient = (dependencies.createProductionClient ?? createTursoClient)({
    url: target.url,
    authToken: target.authToken,
    intMode: "number",
  });
  try {
    const createSchemaClient = dependencies.createSchemaClient ??
      (() => createTursoClient({ url: "file::memory:", intMode: "number" }));
    const inspected = await inspectDatabase(productionClient, migrations, createSchemaClient);
    if (options.mode === "preflight") {
      return createReport("preflight", inspected.state, inspected, migrations);
    }
    if (inspected.state === "PARTIAL" &&
        options.confirmResumeFrom !== inspected.ledger.length + 1) {
      fail("PRODUCTION_RESUME_CONFIRMATION_REQUIRED", inspected.ledger.length + 1);
    }
    if (inspected.state === "UP_TO_DATE") {
      return createReport("apply", "UP_TO_DATE", inspected, migrations, []);
    }

    const appliedThisRun = await applyMigrations(productionClient, migrations);
    const after = await inspectDatabase(productionClient, migrations, createSchemaClient);
    if (after.state !== "UP_TO_DATE") {
      fail("POST_MIGRATION_VERIFICATION_FAILED");
    }
    return {
      ...createReport("apply", "APPLIED", after, migrations),
      appliedThisRun,
    };
  } catch (error) {
    if (error instanceof MigrationCommitOutcomeUnknownError) {
      fail("MIGRATION_COMMIT_OUTCOME_UNKNOWN", error.version);
    }
    if (error instanceof MigrationRollbackOutcomeUnknownError) {
      fail("MIGRATION_ROLLBACK_OUTCOME_UNKNOWN", error.version);
    }
    if (error instanceof MigrationTransactionCleanupError) {
      fail("MIGRATION_TRANSACTION_CLEANUP_FAILED", error.version);
    }
    throw error;
  } finally {
    productionClient.close();
  }
}

function parseArguments(arguments_: string[]): ProductionMigrationOptions {
  const options: ProductionMigrationOptions = { mode: "preflight" };
  const seen = new Set<string>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--preflight") {
      if (seen.has("mode")) fail("CLI_ARGUMENT_INVALID");
      seen.add("mode");
      options.mode = "preflight";
    } else if (argument === "--apply") {
      if (seen.has("mode")) fail("CLI_ARGUMENT_INVALID");
      seen.add("mode");
      options.mode = "apply";
    } else if (argument === "--confirm-database") {
      if (seen.has(argument) || !arguments_[index + 1]) fail("CLI_ARGUMENT_INVALID");
      seen.add(argument);
      options.confirmDatabase = arguments_[index + 1];
      index += 1;
    } else if (argument === "--confirm-apply") {
      if (seen.has(argument) || !arguments_[index + 1]) fail("CLI_ARGUMENT_INVALID");
      seen.add(argument);
      options.confirmApply = arguments_[index + 1];
      index += 1;
    } else if (argument === "--confirm-resume-from") {
      if (seen.has(argument) || !/^[1-9]\d*$/.test(arguments_[index + 1] ?? "")) {
        fail("CLI_ARGUMENT_INVALID");
      }
      seen.add(argument);
      options.confirmResumeFrom = Number(arguments_[index + 1]);
      index += 1;
    } else {
      fail("CLI_ARGUMENT_INVALID");
    }
  }
  return options;
}

function safeErrorReport(error: unknown): Record<string, unknown> {
  if (error instanceof ProductionMigrationError) {
    return {
      status: "FAILED",
      error_code: error.code,
      ...(error.version === undefined ? {} : { migration_version: error.version }),
    };
  }
  if (error instanceof MigrationCommitOutcomeUnknownError) {
    return {
      status: "FAILED",
      error_code: "MIGRATION_COMMIT_OUTCOME_UNKNOWN",
      migration_version: error.version,
    };
  }
  if (error instanceof MigrationRollbackOutcomeUnknownError) {
    return {
      status: "FAILED",
      error_code: "MIGRATION_ROLLBACK_OUTCOME_UNKNOWN",
      migration_version: error.version,
    };
  }
  if (error instanceof MigrationTransactionCleanupError) {
    return {
      status: "FAILED",
      error_code: "MIGRATION_TRANSACTION_CLEANUP_FAILED",
      migration_version: error.version,
    };
  }
  return { status: "FAILED", error_code: "PRODUCTION_MIGRATION_OPERATION_FAILED" };
}

async function runCli(): Promise<void> {
  try {
    const report = await runProductionMigration(process.env, parseArguments(process.argv.slice(2)));
    console.log(JSON.stringify({ status: "OK", ...report }));
  } catch (error) {
    console.error(JSON.stringify(safeErrorReport(error)));
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runCli();
}
