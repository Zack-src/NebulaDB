import type { MigrationResolutionMap } from "@nebuladb/shared";
import { chosenRenames, renameColumnStatement } from "./renameDetection.js";
import type { MigrationDiff, MigrationFieldChange, MigrationTableChange } from "./migrationDiff.js";
import {
  addColumnStatements,
  defaultIndexName,
  dropColumnStatements,
  dropForeignKeyStatement,
  dropIndexStatement,
  dropUniqueStatement,
  fkFallbackName,
  generateCreateIndex,
  generateCreateTable,
  generateDropTable,
  indexColumnNames,
  keptTableNames,
  modifyColumnStatements,
  newlyUniqueColumns,
  q,
  refActionClause,
  type MigrationDialect,
} from "./migrationGenerator.js";

export interface RollbackResult {
  /** Best-effort inverse SQL — empty (just the transaction wrapper) if every change was reversible-nothing, i.e. `diff.hasChanges` was false. */
  sql: string;
  /** Human-readable notes for every change rollback cannot actually undo (dropped data, resolution-driven mutations) — always show these next to the SQL, never let the SQL alone imply full recovery. */
  irreversible: string[];
}

/**
 * Generates a best-effort inverse of `generateMigrationSql`'s output for the same
 * `(diff, resolutions)`: structure is restored, and every place where the forward migration also
 * destroyed data is flagged. Deliberately not a full undo:
 *
 * 1. **Dropped data is gone.** `DROP TABLE`/`DROP COLUMN` (or `DROP_DATA_CONFIRMED`) lose rows;
 *    only a backup taken before deployment recovers them.
 * 2. **Resolution-driven data mutations aren't tracked.** `BACKFILL_DEFAULT`, `CLEAR_COLUMN_DATA`
 *    and `DELETE_OFFENDING_ROWS` keep no record of the old values; they are flagged only.
 * 3. **MySQL DDL isn't transactional**: a failed migration has applied its prefix, while this
 *    output reverses the *complete* diff. The caller (`connections/routes.ts`) only offers a
 *    rollback when it knows what executed.
 */
export function generateRollbackSql(
  diff: MigrationDiff,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap = {},
): RollbackResult {
  if (!diff.hasChanges)
    return { sql: `-- No schema differences were deployed — nothing to roll back\n`, irreversible: [] };

  const statements: string[] = [];
  const irreversible: string[] = [];

  // Not SQL: only whole collections are put back; what a change did inside one is not undone.
  if (dialect === "mongodb" || dialect === "redis") return nonSqlRollback(diff, dialect, resolutions);

  // No transaction around DDL in BigQuery or ClickHouse; Oracle's commits on its own and takes no BEGIN.
  const transactional = dialect !== "bigquery" && dialect !== "clickhouse";
  if (dialect === "postgres") statements.push("BEGIN;");
  else if (dialect === "mysql") statements.push("START TRANSACTION;");
  else if (transactional && dialect !== "oracle") statements.push("BEGIN TRANSACTION;");

  // Secondary indexes: BigQuery and ClickHouse have none.
  const indexed = dialect !== "bigquery" && dialect !== "clickhouse";
  const renames = chosenRenames(diff, resolutions);
  const modified = diff.tables.filter((t) => t.status === "modified");

  // 1. The keys the forward migration added, before the columns and tables they hold on to.
  for (const ref of diff.refs.filter((r) => r.status === "added")) {
    const statement = dropForeignKeyStatement(ref, dialect);
    if (statement) statements.push(statement);
  }

  // 2. The indexes and unique constraints it added, while their columns are still there.
  for (const table of modified) statements.push(...dropAddedIndexes(table, dialect, indexed));

  // 3. Tables that were added by the forward migration -> drop them back out.
  for (const table of diff.tables.filter((t) => t.status === "added" && t.after)) {
    statements.push(generateDropTable(table.name, dialect));
  }

  // 4. Tables that were dropped -> recreate the structure; the data is gone.
  const keptTables = keptTableNames(diff, resolutions);
  for (const table of diff.tables.filter((t) => t.status === "dropped" && t.before)) {
    // The forward migration skipped this drop (the table is still there) — nothing to roll back.
    if (keptTables.has(table.name.toLowerCase())) continue;
    statements.push(generateCreateTable(table.before!, dialect));
    for (const idx of indexed ? table.before!.indexes.filter((i) => !i.pk) : []) {
      const columns = indexColumnNames(table.before!, idx);
      const idxName = idx.name || defaultIndexName(table.name, columns, dialect);
      statements.push(generateCreateIndex(table.name, columns, idxName, dialect, { unique: idx.unique }));
    }
    irreversible.push(`Table "${table.name}" is recreated empty — its data was dropped and cannot be restored.`);
  }

  // 5. Modified tables: fields one by one, then the indexes the forward migration dropped.
  for (const table of modified) {
    // A rename is undone by renaming back; the column kept its data, so nothing is flagged as lost.
    const renamed = renames.get(table.name.toLowerCase()) ?? [];
    for (const { from, to } of renamed) statements.push(renameColumnStatement(table.name, to, from, dialect));
    const skip = new Set(
      renamed.flatMap(({ from, to }) => [`dropped:${from.toLowerCase()}`, `added:${to.toLowerCase()}`]),
    );
    for (const field of table.fields) {
      if (skip.has(`${field.status}:${field.name.toLowerCase()}`)) continue;
      statements.push(...invertFieldChange(table, field, dialect, resolutions, irreversible));
    }
    for (const idx of indexed ? table.droppedIndexes : []) {
      const columns = indexColumnNames(table.before!, idx);
      const idxName = idx.name || defaultIndexName(table.name, columns, dialect);
      statements.push(generateCreateIndex(table.name, columns, idxName, dialect, { unique: idx.unique }));
    }
  }

  // 6. Refs dropped by the forward migration -> recreate them, once everything they need is back.
  for (const ref of diff.refs.filter((r) => r.status === "dropped")) {
    if (keptTables.has(ref.fromTable.toLowerCase())) continue; // never dropped
    if (dialect === "sqlite" || dialect === "clickhouse") continue;
    // Shares `fkFallbackName` with `migrationGenerator.ts` — must match the name the schema was deployed under.
    const fkName = ref.name || fkFallbackName(ref.fromTable, ref.fromField, ref.toTable);
    statements.push(
      `ALTER TABLE ${q(ref.fromTable, dialect)} ADD CONSTRAINT ${q(fkName, dialect)} FOREIGN KEY (${q(ref.fromField, dialect)}) REFERENCES ${q(ref.toTable, dialect)} (${q(ref.toField, dialect)})${refActionClause(ref.before, dialect)}${dialect === "bigquery" ? " NOT ENFORCED" : ""};`,
    );
  }

  if (transactional) statements.push("COMMIT;");
  return { sql: statements.join("\n\n"), irreversible };
}

function dropAddedIndexes(table: MigrationTableChange, dialect: MigrationDialect, indexed: boolean): string[] {
  const statements = (indexed ? table.addedIndexes : []).map((idx) => {
    const name = idx.name || defaultIndexName(table.name, indexColumnNames(table.after!, idx), dialect);
    return dropIndexStatement(table.name, name, dialect);
  });
  // SQLite cannot drop a column its unique index still covers (see `addColumnStatements`).
  const added = table.fields.filter((f) => f.status === "added" && f.after?.unique && !f.after.pk).map((f) => f.name);
  for (const column of [...newlyUniqueColumns(table), ...(dialect === "sqlite" ? added : [])]) {
    const statement = dropUniqueStatement(table.name, column, dialect);
    if (statement) statements.push(statement);
  }
  return statements;
}

/** The rollback of a MongoDB or Redis deployment: collections added are dropped, collections dropped come back empty. */
function nonSqlRollback(
  diff: MigrationDiff,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
): RollbackResult {
  if (dialect === "redis")
    return { sql: `-- Redis stores keys, not tables: there is nothing to roll back\n`, irreversible: [] };
  const statements: string[] = [];
  const irreversible: string[] = [];
  for (const table of diff.tables.filter((t) => t.status === "added" && t.after)) {
    statements.push(generateDropTable(table.name, dialect));
  }
  for (const table of diff.tables.filter((t) => t.status === "dropped" && t.before)) {
    if (resolutions[`table:${table.name.toLowerCase()}`]?.strategy === "KEEP_IN_DB") continue;
    statements.push(generateCreateTable(table.before!, dialect));
    irreversible.push(
      `Collection "${table.name}" is recreated empty — its documents were dropped and cannot be restored.`,
    );
  }
  for (const table of diff.tables.filter((t) => t.status === "modified")) {
    irreversible.push(
      `Collection "${table.name}" keeps the changes made to its fields and indexes: they are not undone.`,
    );
  }
  return { sql: statements.join("\n"), irreversible };
}

function invertFieldChange(
  tableChange: MigrationTableChange,
  fieldChange: MigrationFieldChange,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
  irreversible: string[],
): string[] {
  const tableName = tableChange.name;
  const colName = fieldChange.name;
  const resKey = `column:${tableName.toLowerCase()}.${colName.toLowerCase()}`;
  const resolution = resolutions[resKey];

  if (fieldChange.status === "added") {
    if (resolution?.strategy === "KEEP_IN_DB") return []; // forward migration skipped adding it — nothing to undo
    return dropColumnStatements(tableName, colName, dialect, undefined);
  }

  if (fieldChange.status === "dropped" && fieldChange.before) {
    if (resolution?.strategy === "KEEP_IN_DB") return []; // forward migration skipped dropping it — nothing to undo
    irreversible.push(
      `Column "${tableName}.${colName}" is recreated empty — its data was dropped and cannot be restored.`,
    );
    return addColumnStatements(tableName, colName, fieldChange.before, dialect, {}, undefined);
  }

  if (fieldChange.status === "modified" && fieldChange.before && fieldChange.after) {
    const before = fieldChange.before;

    // Resolution-driven data mutations happened against real rows this
    // function has no record of — flag rather than fabricate an UPDATE that
    // would only be a guess.
    if (resolution?.strategy === "CLEAR_COLUMN_DATA" || resolution?.strategy === "DELETE_OFFENDING_ROWS") {
      irreversible.push(
        `Column "${tableName}.${colName}": the "${resolution.strategy}" resolution changed or removed row data that rollback cannot reconstruct.`,
      );
    } else if (resolution?.strategy === "BACKFILL_DEFAULT") {
      irreversible.push(
        `Column "${tableName}.${colName}": rows backfilled with a default value cannot be told apart from rows that already had it — rollback leaves the backfilled value in place.`,
      );
    }

    // BigQuery only widens a type, so there is no way back to the narrower one.
    const narrowing = dialect === "bigquery" && fieldChange.typeChanged;
    const stmts = modifyColumnStatements(
      tableName,
      narrowing ? { ...fieldChange, typeChanged: false } : fieldChange,
      before,
      dialect,
      {},
      undefined,
    );
    if (narrowing)
      stmts.unshift(`-- BigQuery cannot revert the type of ${q(tableName, dialect)}.${q(colName, dialect)}`);
    return stmts;
  }

  return [];
}
