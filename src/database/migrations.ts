import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";

export interface SqlMigration {
  version: number;
  name: string;
  sql: string;
}

interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
}

export class MigrationCommitOutcomeUnknownError extends Error {
  readonly version: number;
  readonly cleanupFailed: boolean;

  constructor(version: number, cleanupFailed = false) {
    super(
      `Migration ${version} commit outcome is unknown; inspect the migration ledger before retrying` +
      (cleanupFailed ? " (transaction cleanup also failed)" : ""),
    );
    this.name = "MigrationCommitOutcomeUnknownError";
    this.version = version;
    this.cleanupFailed = cleanupFailed;
  }
}

export class MigrationRollbackOutcomeUnknownError extends AggregateError {
  readonly version: number;

  constructor(version: number, errors: unknown[]) {
    super(errors, `Migration ${version} failed and rollback outcome is unknown`);
    this.name = "MigrationRollbackOutcomeUnknownError";
    this.version = version;
  }
}

export class MigrationTransactionCleanupError extends AggregateError {
  readonly version: number;

  constructor(version: number, errors: unknown[]) {
    super(errors, `Migration ${version} transaction cleanup failed`);
    this.name = "MigrationTransactionCleanupError";
    this.version = version;
  }
}

export function migrationChecksum(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

async function enableForeignKeys(client: Client): Promise<void> {
  await client.execute("PRAGMA foreign_keys = ON");
  const result = await client.execute("PRAGMA foreign_keys");
  if (Number(result.rows[0]?.foreign_keys) !== 1) {
    throw new Error("Database connection does not enforce foreign keys");
  }
}

export async function applyMigrations(
  client: Client,
  migrations: SqlMigration[],
): Promise<number[]> {
  await enableForeignKeys(client);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  const versions = new Set<number>();
  for (const migration of ordered) {
    if (!Number.isSafeInteger(migration.version) || migration.version < 1 ||
        !/^[a-z0-9_-]+$/i.test(migration.name) || versions.has(migration.version)) {
      throw new Error(`Invalid or duplicate migration metadata: ${migration.version}`);
    }
    versions.add(migration.version);
  }
  if (ordered.some((migration, index) => migration.version !== index + 1)) {
    throw new Error("Migration files must be numbered consecutively from version 1");
  }
  if (ordered.length === 0) {
    throw new Error("No database migrations were found");
  }

  const schemaTable = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  const hasLedger = schemaTable.rows.length === 1;
  let applied: AppliedMigration[] = [];

  if (hasLedger) {
    const result = await client.execute(
      "SELECT version, name, checksum FROM schema_migrations ORDER BY version",
    );
    applied = result.rows.map((row) => ({
      version: Number(row.version),
      name: String(row.name),
      checksum: String(row.checksum),
    }));
    if (applied.length === 0) {
      throw new Error("Existing migration ledger is empty; refusing to assume database state");
    }
  } else {
    const existingTables = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    );
    if (existingTables.rows.length > 0) {
      throw new Error("Database has tables but no migration ledger; refusing to alter it");
    }
  }

  for (const [index, record] of applied.entries()) {
    const migration = ordered[index];
    if (!migration || migration.version !== record.version ||
        migration.name !== record.name || migrationChecksum(migration.sql) !== record.checksum) {
      throw new Error(`Applied migration ${record.version} does not match the migration files`);
    }
  }

  const appliedVersions = new Set(applied.map((migration) => migration.version));
  const newlyApplied: number[] = [];
  for (const migration of ordered) {
    if (appliedVersions.has(migration.version)) continue;

    const transaction = await client.transaction("write");
    let commitAttempted = false;
    let failure: unknown;
    try {
      const foreignKeys = await transaction.execute("PRAGMA foreign_keys");
      if (Number(foreignKeys.rows[0]?.foreign_keys) !== 1) {
        throw new Error("Migration transaction does not enforce foreign keys");
      }
      await transaction.executeMultiple(migration.sql);
      const violations = await transaction.execute("PRAGMA foreign_key_check");
      if (violations.rows.length > 0) {
        throw new Error(
          `Migration ${migration.version} produced ${violations.rows.length} foreign-key violation(s)`,
        );
      }
      await transaction.execute({
        sql: `INSERT INTO schema_migrations (version, name, checksum, applied_at)
              VALUES (?, ?, ?, ?)`,
        args: [
          migration.version,
          migration.name,
          migrationChecksum(migration.sql),
          new Date().toISOString(),
        ],
      });
      commitAttempted = true;
      await transaction.commit();
      newlyApplied.push(migration.version);
    } catch (error) {
      if (commitAttempted) {
        failure = new MigrationCommitOutcomeUnknownError(migration.version);
      } else {
        failure = error;
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          failure = new MigrationRollbackOutcomeUnknownError(
            migration.version,
            [error, rollbackError],
          );
        }
      }
    }
    try {
      transaction.close();
    } catch (closeError) {
      if (commitAttempted || failure instanceof MigrationCommitOutcomeUnknownError) {
        failure = new MigrationCommitOutcomeUnknownError(migration.version, true);
      } else if (failure instanceof MigrationRollbackOutcomeUnknownError) {
        failure = new MigrationRollbackOutcomeUnknownError(
          migration.version,
          [failure, closeError],
        );
      } else {
        failure = new MigrationTransactionCleanupError(
          migration.version,
          failure ? [failure, closeError] : [closeError],
        );
      }
    }
    if (failure) throw failure;
  }

  const violations = await client.execute("PRAGMA foreign_key_check");
  if (violations.rows.length > 0) {
    throw new Error(`Foreign-key check found ${violations.rows.length} violation(s)`);
  }
  return newlyApplied;
}

export async function verifyMigrationSchema(
  client: Client,
  migrations: SqlMigration[],
  onStage?: (stage: "build-expected-schema" | "read-schema" | "validate-schema") => void,
): Promise<number> {
  onStage?.("build-expected-schema");
  const expected = new Set<string>();
  const declaration = /CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
  const removal = /DROP\s+(TABLE|INDEX|VIEW|TRIGGER)\s+(?:IF\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
  const rename = /ALTER\s+TABLE\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))\s+RENAME\s+TO\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/gi;
  for (const migration of migrations) {
    const operations: Array<{ index: number; apply: () => void }> = [];
    for (const match of migration.sql.matchAll(removal)) {
      const type = match[1].toLowerCase();
      const name = match[2] ?? match[3] ?? match[4] ?? match[5];
      operations.push({
        index: match.index,
        apply: () => {
          if (name) expected.delete(`${type}:${name}`);
        },
      });
    }
    for (const match of migration.sql.matchAll(rename)) {
      const oldName = match[1] ?? match[2] ?? match[3] ?? match[4];
      const newName = match[5] ?? match[6] ?? match[7] ?? match[8];
      operations.push({
        index: match.index,
        apply: () => {
          if (oldName) expected.delete(`table:${oldName}`);
          if (newName) expected.add(`table:${newName}`);
        },
      });
    }
    for (const match of migration.sql.matchAll(declaration)) {
      const type = match[1].toLowerCase();
      const name = match[2] ?? match[3] ?? match[4] ?? match[5];
      operations.push({
        index: match.index,
        apply: () => {
          if (name) expected.add(`${type}:${name}`);
        },
      });
    }
    operations.sort((left, right) => left.index - right.index);
    for (const operation of operations) operation.apply();
  }

  onStage?.("read-schema");
  const result = await client.execute(
    "SELECT type, name FROM sqlite_master " +
    "WHERE type IN ('table', 'index', 'view', 'trigger') AND name NOT LIKE 'sqlite_%'",
  );
  const actual = new Set(result.rows.map((row) => `${String(row.type)}:${String(row.name)}`));
  onStage?.("validate-schema");
  if (expected.size !== actual.size || [...expected].some((object) => !actual.has(object))) {
    const missing = [...expected].filter((object) => !actual.has(object)).sort();
    const unexpected = [...actual].filter((object) => !expected.has(object)).sort();
    const details = [
      missing.length ? `missing: ${missing.join(", ")}` : null,
      unexpected.length ? `unexpected: ${unexpected.join(", ")}` : null,
    ].filter(Boolean).join("; ");
    throw new Error(
      `Database tables, indexes, views, and triggers do not match the applied migrations${details ? ` (${details})` : ""}`,
    );
  }
  return actual.size;
}
