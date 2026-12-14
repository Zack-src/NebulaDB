import type { Field, MigrationResolutionMap, Project, Ref, RefAction, Table } from "@nebuladb/shared";
import { chosenRenames, renameColumnStatement } from "./renameDetection.js";
import { translateType } from "@nebuladb/shared";
import { isCurrentTimeExpression } from "./migrationDiff.js";
import { assertSafeSqlFragment } from "./sqlFragments.js";
import { generateMongoMigration, mongoCreateCollection } from "./mongoMigration.js";
import { q, type MigrationDialect } from "./dialect.js";
import type { MigrationDiff, MigrationFieldChange, MigrationTableChange } from "./migrationDiff.js";

export type { MigrationDialect };

/**
 * The SQL dialects that have no foreign key enforced, no unique constraint and no secondary index of the usual kind:
 * BigQuery and ClickHouse declare at most a key. (MongoDB keeps its own indexes, see `mongoMigration.ts`; Redis holds
 * no table at all.)
 */
const FLAT_SQL_DIALECTS: ReadonlySet<MigrationDialect> = new Set(["bigquery", "clickhouse"]);

/**
 * The type actually emitted into SQL for `field` on `dialect`: the engine-
 * native translation of what was written (see `translateType`), unless the
 * user explicitly opted to keep it as-written for this column via a
 * `KEEP_AS_WRITTEN` resolution (see `TYPE_TRANSLATION_SUGGESTED` risks).
 * Translating by default — rather than only on confirmation — is deliberate:
 * a schema authored against one engine's vocabulary should deploy cleanly to
 * another out of the box, with the risk/resolution flow existing only to
 * let a user override specific columns, not gate the feature entirely.
 */
export function effectiveType(
  field: Field,
  dialect: MigrationDialect,
  tableName: string,
  resolutions: MigrationResolutionMap = {},
): string {
  const resKey = `column:${tableName.toLowerCase()}.${field.name.toLowerCase()}`;
  const safe = (type: string) => assertSafeSqlFragment(type, dialect, `the type of ${tableName}.${field.name}`);
  if (resolutions[resKey]?.strategy === "KEEP_AS_WRITTEN") return safe(field.type || "text");
  // `decimal(18.6)` is a typo for `decimal(18,6)` that no engine accepts — repair it rather than emit invalid SQL.
  const type = (field.type || "text").replace(/\((\d+)\.(\d+)\)/, "($1,$2)");
  return safe(translateType(type, dialect).type);
}

/**
 * The part of a schema `dialect` can hold — what is compared with a database
 * of that engine and deployed to it. BigQuery refuses a foreign key from a
 * table to itself (`user.superior_id` to `user.id`), and has neither unique
 * constraints nor indexes: left in, those would fail a deployment or show as
 * still to do in every plan.
 */
export function schemaForDialect(project: Project, dialect: MigrationDialect): Project {
  // Redis keeps keys, not tables: nothing of the schema is deployed to it, nor expected back from it.
  if (dialect === "redis") return { ...project, tables: [], refs: [] };
  // MongoDB has no foreign key; its collections keep the unique and secondary indexes the schema declares.
  if (dialect === "mongodb") return { ...project, refs: [] };
  if (!FLAT_SQL_DIALECTS.has(dialect)) return project;
  return {
    ...project,
    // ClickHouse has no foreign key at all.
    refs: dialect === "clickhouse" ? [] : project.refs.filter((ref) => ref.from.tableId !== ref.to.tableId),
    tables: project.tables.map((table) => ({
      ...table,
      fields: table.fields.map((field) => (field.unique ? { ...field, unique: false } : field)),
      // The primary key is the one "index" BigQuery knows, as a constraint of the table.
      indexes: table.indexes.filter((index) => index.pk),
    })),
  };
}

export { q };

/**
 * Deterministic, dependency-free string hash (FNV-1a) — this file is bundled
 * for the browser too (the web app's local DBML export), so `node:crypto`
 * isn't an option here.
 */
function fnv1aHex(str: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Safely under every dialect's identifier limit this generator targets (MySQL/Postgres: 63-64, Oracle 12.2+: 128) — 60 leaves room for the hash suffix below. */
const MAX_FK_NAME_LENGTH = 60;

/**
 * Fallback constraint name for an unnamed ref. Includes `toTable` — without
 * it, one column fanning out to several FKs (a PK referenced by more than one
 * child table) would generate the same name twice. Long table/field names can
 * still overflow a dialect's identifier limit, so anything past
 * `MAX_FK_NAME_LENGTH` gets truncated and given a short content hash instead
 * of silently colliding after truncation.
 */
export function fkFallbackName(fromTable: string, fromField: string, toTable: string): string {
  const full = `fk_${fromTable}_${fromField}_${toTable}`;
  if (full.length <= MAX_FK_NAME_LENGTH) return full;
  const suffix = fnv1aHex(full);
  return `${full.slice(0, MAX_FK_NAME_LENGTH - suffix.length - 1)}_${suffix}`;
}

const SQL_REF_ACTION: Record<RefAction, string> = {
  cascade: "CASCADE",
  restrict: "RESTRICT",
  "set null": "SET NULL",
  "set default": "SET DEFAULT",
  "no action": "NO ACTION",
};

/** Oracle only recognizes `ON DELETE CASCADE`/`ON DELETE SET NULL` on a FK — no `ON UPDATE` action at all, and no `RESTRICT`/`SET DEFAULT`/`NO ACTION` keyword (that's already how an Oracle FK behaves by default). */
const ORACLE_ON_DELETE: Partial<Record<RefAction, string>> = {
  cascade: "CASCADE",
  "set null": "SET NULL",
};

/**
 * `ON DELETE`/`ON UPDATE` clause for a `FOREIGN KEY` statement, empty string if
 * neither action is set. Dialect-aware because the DBML-level action vocabulary
 * (shared with Postgres/MySQL/SQL Server) isn't uniformly supported: see
 * `ORACLE_ON_DELETE` above, and T-SQL has no `RESTRICT` keyword (mapped to its
 * closest equivalent, `NO ACTION`, instead of emitting invalid SQL).
 */
export function refActionClause(ref: Ref | undefined, dialect: MigrationDialect): string {
  if (!ref) return "";
  // A BigQuery foreign key is a declaration the engine never enforces: there is nothing for it to do on delete or update.
  if (FLAT_SQL_DIALECTS.has(dialect) || dialect === "mongodb" || dialect === "redis") return "";

  if (dialect === "oracle") {
    const action = ref.onDelete && ORACLE_ON_DELETE[ref.onDelete];
    return action ? ` ON DELETE ${action}` : "";
  }

  const mapAction = (action: RefAction): string =>
    dialect === "mssql" && action === "restrict" ? "NO ACTION" : SQL_REF_ACTION[action];

  const parts: string[] = [];
  if (ref.onDelete) parts.push(`ON DELETE ${mapAction(ref.onDelete)}`);
  if (ref.onUpdate) parts.push(`ON UPDATE ${mapAction(ref.onUpdate)}`);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function isSqlExpression(val: string): boolean {
  const v = val.trim().toLowerCase();
  return (
    v.endsWith("()") ||
    v === "current_timestamp" ||
    v === "current_date" ||
    v === "current_time" ||
    v === "null" ||
    v === "true" ||
    v === "false" ||
    v.startsWith("(") ||
    v.startsWith("'") ||
    !Number.isNaN(Number(v))
  );
}

/** MySQL and BigQuery read `\'` as an escaped quote: a backslash in the text has to be doubled or it can close the literal. */
function quoteSqlString(value: string, dialect: MigrationDialect): string {
  const text =
    dialect === "mysql" || dialect === "bigquery" || dialect === "clickhouse" ? value.replace(/\\/g, "\\\\") : value;
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * The SQL literal for `field.default`. With a `defaultKind` (anything parsed
 * from DBML) there's nothing to guess: an expression is emitted as-is, a
 * string is always quoted — even one that looks like `now()`. Without one
 * (older data, values typed in the field editor), `legacyGuess` decides, as
 * before. `null` when there is no default.
 */
export function sqlDefaultLiteral(
  field: Field,
  legacyGuess: (trimmed: string) => string,
  dialect: MigrationDialect,
): string | null {
  if (field.default === undefined || field.default === "") return null;
  const d = field.default.trim();
  // Whatever is emitted as typed is one expression, not a statement of its own.
  const safe = (literal: string) => assertSafeSqlFragment(literal, dialect, `the default of ${field.name}`);
  switch (field.defaultKind) {
    case "expression":
    case "number":
      return safe(d);
    case "boolean":
      return safe(d.toLowerCase() === "null" ? "NULL" : d.toUpperCase());
    case "string":
      return quoteSqlString(field.default, dialect);
    default:
      return safe(legacyGuess(d));
  }
}

/** The spellings of "the current date and time" each engine takes as a default, lower case. */
const NOW_NATIVE: Record<MigrationDialect, string[]> = {
  postgres: ["now()", "current_timestamp", "localtimestamp"],
  mysql: ["now()", "current_timestamp", "current_timestamp()", "localtimestamp"],
  sqlite: ["current_timestamp"],
  mssql: ["getdate()", "sysdatetime()", "current_timestamp"],
  oracle: ["current_timestamp", "localtimestamp", "sysdate", "systimestamp"],
  bigquery: [],
  clickhouse: ["now()", "current_timestamp"],
  mongodb: [],
  redis: [],
};

/**
 * A default written for one engine, as `dialect` takes it. Only "now" is
 * translated — `GETDATE()` deployed on PostgreSQL, `now()` on SQL Server —
 * and only where the spelling written is not valid already; anything else is
 * returned as it is. BigQuery wants the function of the column's own type.
 */
export function translateDefaultExpression(literal: string, dialect: MigrationDialect, targetType: string): string {
  const bare = literal
    .trim()
    .replace(/^\((.*)\)$/, "$1")
    .trim()
    .toLowerCase();
  if (!isCurrentTimeExpression(literal)) return literal;
  if (dialect === "bigquery") {
    const type = targetType.trim().toLowerCase();
    if (type.startsWith("timestamp")) return "CURRENT_TIMESTAMP()";
    if (type === "date") return "CURRENT_DATE()";
    if (type === "time") return "CURRENT_TIME()";
    return "CURRENT_DATETIME()";
  }
  if (NOW_NATIVE[dialect].includes(bare)) return literal;
  return dialect === "mssql" ? "GETDATE()" : "CURRENT_TIMESTAMP";
}

const BQ_STRING_TYPES = new Set(["STRING", "VARCHAR", "TEXT", "CHAR", "CHARACTER", "NVARCHAR", "NCHAR"]);
const BQ_NUMBER_TYPES = new Set([
  "INT64",
  "INT",
  "INTEGER",
  "BIGINT",
  "SMALLINT",
  "TINYINT",
  "BYTEINT",
  "FLOAT64",
  "FLOAT",
  "DOUBLE",
  "NUMERIC",
  "DECIMAL",
  "BIGNUMERIC",
  "BIGDECIMAL",
]);
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;

/**
 * A BigQuery `DEFAULT` must have exactly the type of its column: `STRING DEFAULT 0` is refused ("Column default
 * expression has type INT64 which cannot be assigned to column type STRING"), where other engines convert. A
 * number or a boolean written for a text column is therefore quoted, and a quoted number or boolean written for a
 * numeric or boolean column is unquoted. Anything else (an expression, a real string) is left as it is.
 */
export function coerceBigQueryDefault(literal: string, type: string): string {
  const base = type
    .trim()
    .toUpperCase()
    .replace(/[(<].*$/s, "")
    .trim();
  const bare = literal.trim();
  const quoted = /^'((?:[^']|'')*)'$/s.exec(bare);
  if (BQ_STRING_TYPES.has(base)) {
    return PLAIN_NUMBER.test(bare) || /^(true|false)$/i.test(bare) ? quoteSqlString(bare, "bigquery") : literal;
  }
  if (quoted && BQ_NUMBER_TYPES.has(base) && PLAIN_NUMBER.test(quoted[1]!)) return quoted[1]!;
  if (quoted && base === "BOOL" && /^(true|false)$/i.test(quoted[1]!)) return quoted[1]!.toUpperCase();
  return literal;
}

/** A ClickHouse column cannot hold NULL unless its type says so (`Nullable(String)`); a column of the key never does. */
export function clickhouseColumnType(type: string, field: Pick<Field, "notNull" | "pk">): string {
  return field.notNull || field.pk ? type : `Nullable(${type})`;
}

/**
 * What makes the database number an `increment` column itself — the clauses
 * the SQL export (`projectToSql`) writes, so a deployed table and an exported
 * one agree. SQLite has nothing to add: its `INTEGER PRIMARY KEY` already
 * numbers the rows. BigQuery has no such column at all.
 */
const IDENTITY_CLAUSE: Partial<Record<MigrationDialect, string>> = {
  postgres: "GENERATED BY DEFAULT AS IDENTITY",
  mysql: "AUTO_INCREMENT",
  mssql: "IDENTITY(1,1)",
  oracle: "GENERATED BY DEFAULT AS IDENTITY",
};

/**
 * `identity` is for a column of a table being created: there the `increment`
 * setting becomes the dialect's identity clause. Adding or altering a column
 * leaves it out — no engine turns an existing column into an identity with a
 * plain `ALTER`, and MySQL refuses `AUTO_INCREMENT` on a column that is no key.
 */
export function formatColumnDef(
  field: Field,
  dialect: MigrationDialect,
  typeOverride?: string,
  options: { identity?: boolean } = {},
): string {
  const type = assertSafeSqlFragment(typeOverride ?? (field.type || "text"), dialect, `the type of ${field.name}`);
  const defaultOf = (legacyGuess: (trimmed: string) => string) => {
    const literal = sqlDefaultLiteral(field, legacyGuess, dialect);
    return literal === null ? null : translateDefaultExpression(literal, dialect, type);
  };
  if (dialect === "bigquery") {
    // GoogleSQL: the type, the default, then NOT NULL. Keys are table constraints (never enforced) and UNIQUE does not exist.
    const parts = [q(field.name, dialect), type];
    const literal = defaultOf((d) => (isSqlExpression(d) ? d : quoteSqlString(d, dialect)));
    if (literal !== null) parts.push(`DEFAULT ${coerceBigQueryDefault(literal, type)}`);
    if (field.notNull || field.pk) parts.push("NOT NULL");
    return parts.join(" ");
  }
  if (dialect === "clickhouse") {
    // No identity column, no UNIQUE, no inline key: the key is the table's ORDER BY (see `generateCreateTable`).
    const parts = [q(field.name, dialect), clickhouseColumnType(type, field)];
    const literal = defaultOf((d) => (isSqlExpression(d) ? d : quoteSqlString(d, dialect)));
    if (literal !== null) parts.push(`DEFAULT ${literal}`);
    return parts.join(" ");
  }
  const identity = options.identity && field.increment ? IDENTITY_CLAUSE[dialect] : undefined;
  const parts = [q(field.name, dialect), type];
  // MySQL wants AUTO_INCREMENT after the key it rests on; the others take their clause right after the type.
  if (identity && dialect !== "mysql") parts.push(identity);
  // An identity column takes its value from the engine: a default on top is refused.
  const literal = identity ? null : defaultOf((d) => (isSqlExpression(d) ? d : quoteSqlString(d, dialect)));
  // Oracle's grammar puts DEFAULT before any column constraint (`NUMBER DEFAULT 0 NOT NULL`): after, ORA-03076.
  if (dialect === "oracle" && literal !== null) parts.push(`DEFAULT ${literal}`);
  if (field.pk) parts.push("PRIMARY KEY");
  if (field.notNull && !field.pk) parts.push("NOT NULL");
  if (field.unique && !field.pk) parts.push("UNIQUE");
  if (dialect !== "oracle" && literal !== null) {
    // MySQL 8 refuses a plain default on a TEXT/BLOB column ("can't have a default value"); in parentheses it is an
    // expression default, which it takes.
    const lob = dialect === "mysql" && /^(tiny|medium|long)?(text|blob)\b/i.test(type.trim());
    parts.push(`DEFAULT ${lob && !literal.startsWith("(") ? `(${literal})` : literal}`);
  }
  if (identity && dialect === "mysql") parts.push(identity);
  return parts.join(" ");
}

export function generateCreateTable(
  table: Table,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap = {},
): string {
  if (dialect === "mongodb") return mongoCreateCollection(table);
  if (dialect === "redis") return `-- Redis stores keys, not tables: ${table.name} is not created`;
  // Composite PK
  const pkIndex = table.indexes.find((i) => i.pk && i.fieldIds.length > 1);
  // The columns of a composite key are not flagged one by one, yet none of them may be NULL: ClickHouse refuses a
  // nullable column in its sorting key.
  const inKey = (f: Field) => dialect === "clickhouse" && Boolean(pkIndex?.fieldIds.includes(f.id));
  const colDefs = table.fields.map((f) => {
    const column = inKey(f) ? { ...f, notNull: true } : f;
    return `  ${formatColumnDef(column, dialect, effectiveType(f, dialect, table.name, resolutions), { identity: true })}`;
  });
  if (pkIndex && dialect !== "clickhouse") {
    const pkCols = pkIndex.fieldIds
      .map((id) => table.fields.find((f) => f.id === id)?.name ?? id)
      .map((n) => q(n, dialect))
      .join(", ");
    colDefs.push(`  PRIMARY KEY (${pkCols})${dialect === "bigquery" ? " NOT ENFORCED" : ""}`);
  } else if (dialect === "bigquery") {
    // Elsewhere the key sits on its column; BigQuery only knows it as a constraint of the table, kept for the optimizer and never checked.
    const pkCols = table.fields.filter((f) => f.pk).map((f) => q(f.name, dialect));
    if (pkCols.length > 0) colDefs.push(`  PRIMARY KEY (${pkCols.join(", ")}) NOT ENFORCED`);
  }

  if (dialect === "clickhouse") {
    // Every ClickHouse table needs an engine: MergeTree sorts its rows by the key, or by nothing when there is none.
    const keyColumns = pkIndex
      ? pkIndex.fieldIds.map((id) => table.fields.find((f) => f.id === id)?.name ?? id)
      : table.fields.filter((f) => f.pk).map((f) => f.name);
    const order = keyColumns.length > 0 ? `(${keyColumns.map((n) => q(n, dialect)).join(", ")})` : "tuple()";
    return `CREATE TABLE ${q(table.name, dialect)} (\n${colDefs.join(",\n")}\n)\nENGINE = MergeTree\nORDER BY ${order};`;
  }

  return `CREATE TABLE ${q(table.name, dialect)} (\n${colDefs.join(",\n")}\n);`;
}

/** The default name of an index on `columns`, as the migrations give it. */
export function defaultIndexName(tableName: string, columns: string[], dialect?: MigrationDialect): string {
  const name = `idx_${tableName}_${columns.join("_")}`;
  const max = dialect ? MAX_IDENTIFIER_LENGTH[dialect] : undefined;
  if (!max || name.length <= max) return name;
  // Too long for the engine (MySQL: "Identifier name is too long"): cut it, and end with a hash of the whole name so
  // two long names that share their beginning stay distinct.
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 16777619) >>> 0;
  const suffix = `_${hash.toString(16).padStart(8, "0")}`;
  return name.slice(0, max - suffix.length) + suffix;
}

/** The longest identifier an engine takes, where it is shorter than what a generated name can reach. */
const MAX_IDENTIFIER_LENGTH: Partial<Record<MigrationDialect, number>> = { mysql: 64, postgres: 63 };

/**
 * One `CREATE INDEX`, in the dialect's syntax: the migration generator's own, also used to offer an
 * index suggestion as text. BigQuery has no secondary index, so it gets a comment.
 */
export function generateCreateIndex(
  tableName: string,
  columns: string[],
  name: string,
  dialect: MigrationDialect,
  options: { unique?: boolean; schema?: string | null } = {},
): string {
  const table = options.schema ? `${q(options.schema, dialect)}.${q(tableName, dialect)}` : q(tableName, dialect);
  if (FLAT_SQL_DIALECTS.has(dialect)) {
    return `-- ${dialect === "bigquery" ? "BigQuery" : "ClickHouse"} has no secondary indexes: ${q(name, dialect)} on ${table} is not created`;
  }
  const unique = options.unique ? "UNIQUE " : "";
  const cols = columns.map((column) => q(column, dialect)).join(", ");
  // Neither SQL Server, Oracle nor MySQL supports "IF NOT EXISTS" on CREATE INDEX (MariaDB does, MySQL does not).
  const ifNotExists = dialect === "mssql" || dialect === "oracle" || dialect === "mysql" ? "" : "IF NOT EXISTS ";
  return `CREATE ${unique}INDEX ${ifNotExists}${q(name, dialect)} ON ${table} (${cols});`;
}

/** The names of an index's columns, as `table` declares them. */
export function indexColumnNames(table: Table, index: { fieldIds: string[] }): string[] {
  return index.fieldIds.map((id) => table.fields.find((f) => f.id === id)?.name ?? id);
}

export function dropIndexStatement(table: string, name: string, dialect: MigrationDialect): string {
  if (dialect === "mysql" || dialect === "mssql") return `DROP INDEX ${q(name, dialect)} ON ${q(table, dialect)};`;
  if (dialect === "oracle") return `DROP INDEX ${q(name, dialect)};`;
  return `DROP INDEX IF EXISTS ${q(name, dialect)};`;
}

/** The columns of a table that already existed and are now to be unique. A new column says it in its definition. */
export function newlyUniqueColumns(change: MigrationDiff["tables"][number]): string[] {
  return change.fields.filter((f) => f.status === "modified" && f.uniqueChanged && f.after?.unique).map((f) => f.name);
}

const uniqueName = (table: string, column: string, dialect: MigrationDialect) =>
  defaultIndexName(table, [column], dialect).replace(/^idx_/, "uq_");

export function addUniqueStatement(table: string, column: string, dialect: MigrationDialect): string | null {
  if (FLAT_SQL_DIALECTS.has(dialect)) return null;
  const name = uniqueName(table, column, dialect);
  // SQLite adds no constraint to an existing table; a unique index does the same work.
  if (dialect === "sqlite") return generateCreateIndex(table, [column], name, dialect, { unique: true });
  return `ALTER TABLE ${q(table, dialect)} ADD CONSTRAINT ${q(name, dialect)} UNIQUE (${q(column, dialect)});`;
}

export function dropUniqueStatement(table: string, column: string, dialect: MigrationDialect): string | null {
  if (FLAT_SQL_DIALECTS.has(dialect)) return null;
  const name = uniqueName(table, column, dialect);
  if (dialect === "sqlite" || dialect === "mysql") return dropIndexStatement(table, name, dialect);
  return `ALTER TABLE ${q(table, dialect)} DROP CONSTRAINT ${q(name, dialect)};`;
}

export function generateDropTable(tableName: string, dialect: MigrationDialect): string {
  if (dialect === "mongodb") return JSON.stringify({ drop: tableName });
  if (dialect === "redis") return `-- Redis stores keys, not tables: ${tableName} is not dropped`;
  if (dialect === "postgres") return `DROP TABLE IF EXISTS ${q(tableName, dialect)} CASCADE;`;
  if (dialect === "oracle") return `DROP TABLE ${q(tableName, dialect)} CASCADE CONSTRAINTS;`;
  return `DROP TABLE IF EXISTS ${q(tableName, dialect)};`;
}

type Resolution = MigrationResolutionMap[string] | undefined;

/** Literal for a DEFAULT clause in an ALTER statement: quoted unless it already looks like a literal/expression. */
function alterDefaultLiteral(raw: string, dialect: MigrationDialect): string {
  const d = raw.trim();
  return d.startsWith("'") || d.startsWith("(") || !Number.isNaN(Number(d)) ? d : quoteSqlString(d, dialect);
}

export function dropColumnStatements(
  table: string,
  col: string,
  dialect: MigrationDialect,
  resolution: Resolution,
): string[] {
  if (resolution?.strategy === "KEEP_IN_DB") {
    return [`-- Kept column ${q(table, dialect)}.${q(col, dialect)} per resolution choice`];
  }
  const ifExists = dialect === "postgres" || dialect === "mssql" ? "IF EXISTS " : "";
  const drop = `ALTER TABLE ${q(table, dialect)} DROP COLUMN ${ifExists}${q(col, dialect)};`;
  // One statement with the drop: the drivers run each on its own, and the variable must not outlive it.
  return [dialect === "mssql" ? `${mssqlReleaseColumn(table, col, ["default", "unique"])}\n${drop}` : drop];
}

/**
 * SQL Server names a column's DEFAULT and UNIQUE constraints itself, and refuses to drop or retype the column while
 * they are there: their names are looked up as the script runs. No semicolon inside, the drivers split on them.
 */
function mssqlReleaseColumn(table: string, col: string, kinds: ("default" | "unique")[]): string {
  const object = quoteSqlString(q(table, "mssql"), "mssql");
  const column = quoteSqlString(col, "mssql");
  const found = {
    default: `SELECT name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID(${object}) AND parent_column_id = COLUMNPROPERTY(OBJECT_ID(${object}), ${column}, 'ColumnId')`,
    unique: `SELECT k.name FROM sys.key_constraints k JOIN sys.index_columns i ON i.object_id = k.parent_object_id AND i.index_id = k.unique_index_id WHERE k.type = 'UQ' AND k.parent_object_id = OBJECT_ID(${object}) AND i.column_id = COLUMNPROPERTY(OBJECT_ID(${object}), ${column}, 'ColumnId')`,
  };
  // Named after the column: two of them in one hand-run batch must not collide.
  const variable = `@drop_${`${table}_${col}`.replace(/[^A-Za-z0-9_]/g, "_")}_${kinds.join("_")}`.slice(0, 120);
  const prefix = quoteSqlString(`ALTER TABLE ${q(table, "mssql")} DROP CONSTRAINT `, "mssql");
  return `DECLARE ${variable} nvarchar(max) = (SELECT STRING_AGG(${prefix} + QUOTENAME(c.name), N' ') FROM (${kinds.map((k) => found[k]).join(" UNION ALL ")}) c)\nEXEC(${variable})`;
}

export function addColumnStatements(
  table: string,
  col: string,
  after: Field,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
  resolution: Resolution,
): string[] {
  if (resolution?.strategy === "KEEP_IN_DB") {
    return [`-- Skipped adding column ${q(table, dialect)}.${q(col, dialect)} per resolution choice`];
  }

  const fieldToAdd = { ...after };
  if (resolution?.value) {
    // A value typed into the resolution dialog: no DBML kind, so it's guessed like before.
    fieldToAdd.default = resolution.value;
    delete fieldToAdd.defaultKind;
  }
  // SQLite refuses to add a UNIQUE column: the column, then its unique index.
  if (dialect === "sqlite" && fieldToAdd.unique && !fieldToAdd.pk) {
    const plain = { ...fieldToAdd, unique: false };
    return [
      ...addColumnStatements(table, col, plain, dialect, resolutions, undefined),
      addUniqueStatement(table, col, dialect)!,
    ];
  }
  const colDef = formatColumnDef(fieldToAdd, dialect, effectiveType(after, dialect, table, resolutions));
  if (dialect === "mssql") return [`ALTER TABLE ${q(table, dialect)} ADD ${colDef};`];
  if (dialect === "oracle") return [`ALTER TABLE ${q(table, dialect)} ADD (${colDef});`];
  return [`ALTER TABLE ${q(table, dialect)} ADD COLUMN ${colDef};`];
}

/** Backfill or clear data before applying alterations, per the user's resolution choice. */
function dataFixStatements(table: string, col: string, dialect: MigrationDialect, resolution: Resolution): string[] {
  const t = q(table, dialect);
  const c = q(col, dialect);
  if (dialect === "clickhouse") {
    // ClickHouse changes rows with mutations, which are ALTERs.
    if (resolution?.strategy === "CLEAR_COLUMN_DATA") return [`ALTER TABLE ${t} UPDATE ${c} = NULL WHERE 1;`];
    if (resolution?.strategy === "BACKFILL_DEFAULT" && resolution.value) {
      const val =
        resolution.value.startsWith("'") || !Number.isNaN(Number(resolution.value))
          ? resolution.value
          : quoteSqlString(resolution.value, dialect);
      return [`ALTER TABLE ${t} UPDATE ${c} = ${val} WHERE ${c} IS NULL;`];
    }
    if (resolution?.strategy === "DELETE_OFFENDING_ROWS") return [`ALTER TABLE ${t} DELETE WHERE ${c} IS NULL;`];
    return [];
  }
  if (resolution?.strategy === "CLEAR_COLUMN_DATA") {
    return [`UPDATE ${t} SET ${c} = NULL;`];
  }
  if (resolution?.strategy === "BACKFILL_DEFAULT" && resolution.value) {
    const val =
      resolution.value.startsWith("'") || !Number.isNaN(Number(resolution.value))
        ? resolution.value
        : `'${resolution.value.replace(/'/g, "''")}'`;
    return [`UPDATE ${t} SET ${c} = ${val} WHERE ${c} IS NULL;`];
  }
  if (resolution?.strategy === "DELETE_OFFENDING_ROWS") {
    return [`DELETE FROM ${t} WHERE ${c} IS NULL;`];
  }
  return [];
}

function typeChangeStatement(
  table: string,
  col: string,
  after: Field,
  targetType: string,
  dialect: MigrationDialect,
): string {
  const t = q(table, dialect);
  const c = q(col, dialect);
  switch (dialect) {
    case "postgres":
      return `ALTER TABLE ${t} ALTER COLUMN ${c} TYPE ${targetType} USING ${c}::${targetType};`;
    case "mssql":
      return `ALTER TABLE ${t} ALTER COLUMN ${c} ${targetType}${after.notNull ? " NOT NULL" : ""};`;
    case "oracle":
      return `ALTER TABLE ${t} MODIFY (${c} ${targetType});`;
    case "bigquery":
      // Only widening changes are accepted (INT64 to NUMERIC, a longer STRING…); BigQuery refuses the others itself.
      return `ALTER TABLE ${t} ALTER COLUMN ${c} SET DATA TYPE ${targetType};`;
    case "clickhouse":
      return `ALTER TABLE ${t} MODIFY COLUMN ${c} ${clickhouseColumnType(targetType, after)};`;
    default:
      return `-- SQLite type altered for ${t}.${c} -> ${targetType}`;
  }
}

function nullabilityChangeStatement(
  table: string,
  col: string,
  after: Field,
  targetType: string,
  dialect: MigrationDialect,
): string | undefined {
  const t = q(table, dialect);
  const c = q(col, dialect);
  if (dialect === "postgres") {
    return `ALTER TABLE ${t} ALTER COLUMN ${c} ${after.notNull ? "SET" : "DROP"} NOT NULL;`;
  }
  if (dialect === "mssql") {
    // mssql folds nullability into the same ALTER COLUMN as a type change — repeat the
    // full column def so a nullability-only change still specifies a type.
    return `ALTER TABLE ${t} ALTER COLUMN ${c} ${targetType}${after.notNull ? " NOT NULL" : " NULL"};`;
  }
  if (dialect === "oracle") {
    return `ALTER TABLE ${t} MODIFY (${c} ${after.notNull ? "NOT NULL" : "NULL"});`;
  }
  if (dialect === "bigquery") {
    return after.notNull
      ? `-- BigQuery cannot make an existing column NOT NULL: ${t}.${c} stays nullable`
      : `ALTER TABLE ${t} ALTER COLUMN ${c} DROP NOT NULL;`;
  }
  // Nullability is part of a ClickHouse column's type: the whole type is stated again.
  if (dialect === "clickhouse")
    return `ALTER TABLE ${t} MODIFY COLUMN ${c} ${clickhouseColumnType(targetType, after)};`;
  return undefined;
}

function defaultChangeStatement(
  table: string,
  col: string,
  after: Field,
  dialect: MigrationDialect,
): string | undefined {
  const t = q(table, dialect);
  const c = q(col, dialect);
  const written = sqlDefaultLiteral(after, (d) => alterDefaultLiteral(d, dialect), dialect);
  const literal = written === null ? null : translateDefaultExpression(written, dialect, after.type || "text");
  if (dialect === "postgres" || dialect === "bigquery") {
    return literal !== null
      ? `ALTER TABLE ${t} ALTER COLUMN ${c} SET DEFAULT ${literal};`
      : `ALTER TABLE ${t} ALTER COLUMN ${c} DROP DEFAULT;`;
  }
  if (dialect === "oracle") {
    return `ALTER TABLE ${t} MODIFY (${c} DEFAULT ${literal ?? "NULL"});`;
  }
  if (dialect === "clickhouse") {
    return literal !== null
      ? `ALTER TABLE ${t} MODIFY COLUMN ${c} DEFAULT ${literal};`
      : `ALTER TABLE ${t} MODIFY COLUMN ${c} REMOVE DEFAULT;`;
  }
  return undefined;
}

export function modifyColumnStatements(
  table: string,
  fieldChange: MigrationFieldChange,
  after: Field,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
  resolution: Resolution,
): string[] {
  const col = fieldChange.name;
  const stmts = dataFixStatements(table, col, dialect, resolution);
  const targetType = effectiveType(after, dialect, table, resolutions);
  const { typeChanged, notNullChanged, defaultChanged } = fieldChange;

  if (dialect === "mysql") {
    // One MODIFY restates the whole column, whatever changed. Without its keys: those it has already.
    if (typeChanged || notNullChanged || defaultChanged) {
      const column = formatColumnDef({ ...after, pk: false, unique: false }, dialect, targetType, { identity: true });
      stmts.push(`ALTER TABLE ${q(table, dialect)} MODIFY COLUMN ${column};`);
    }
    return stmts;
  }

  // SQL Server: the default is a constraint of its own, in the way of a new type, and replaced rather than altered.
  const redefault = dialect === "mssql" && (typeChanged || defaultChanged);
  if (redefault) stmts.push(`${mssqlReleaseColumn(table, col, ["default"])};`);
  if (typeChanged) stmts.push(typeChangeStatement(table, col, after, targetType, dialect));
  // SQL Server and ClickHouse state nullability along with the type; the others need their own statement.
  if (notNullChanged && !(typeChanged && (dialect === "mssql" || dialect === "clickhouse"))) {
    const stmt = nullabilityChangeStatement(table, col, after, targetType, dialect);
    if (stmt) stmts.push(stmt);
  }
  if (redefault) {
    const literal = sqlDefaultLiteral(after, (d) => alterDefaultLiteral(d, dialect), dialect);
    if (literal !== null) {
      const value = translateDefaultExpression(literal, dialect, after.type || "text");
      stmts.push(`ALTER TABLE ${q(table, dialect)} ADD DEFAULT ${value} FOR ${q(col, dialect)};`);
    }
  } else if (defaultChanged) {
    const stmt = defaultChangeStatement(table, col, after, dialect);
    if (stmt) stmts.push(stmt);
  }
  return stmts;
}

function generateFieldAlterations(
  tableChange: MigrationTableChange,
  fieldChange: MigrationFieldChange,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
): string[] {
  const tableName = tableChange.name;
  const colName = fieldChange.name;
  const resolution = resolutions[`column:${tableName.toLowerCase()}.${colName.toLowerCase()}`];

  if (fieldChange.status === "dropped") {
    return dropColumnStatements(tableName, colName, dialect, resolution);
  }
  if (fieldChange.status === "added" && fieldChange.after) {
    return addColumnStatements(tableName, colName, fieldChange.after, dialect, resolutions, resolution);
  }
  if (fieldChange.status === "modified" && fieldChange.after) {
    return modifyColumnStatements(tableName, fieldChange, fieldChange.after, dialect, resolutions, resolution);
  }
  return [];
}

/** `ALTER TABLE … DROP CONSTRAINT` for a foreign key the schema no longer declares; `null` where the engine has no such statement (SQLite). */
export function dropForeignKeyStatement(ref: MigrationDiff["refs"][number], dialect: MigrationDialect): string | null {
  const fkName = ref.name || fkFallbackName(ref.fromTable, ref.fromField, ref.toTable);
  if (dialect === "clickhouse" || dialect === "mongodb" || dialect === "redis") return null;
  if (dialect === "postgres" || dialect === "mssql" || dialect === "bigquery") {
    return `ALTER TABLE ${q(ref.fromTable, dialect)} DROP CONSTRAINT IF EXISTS ${q(fkName, dialect)};`;
  }
  if (dialect === "mysql") return `ALTER TABLE ${q(ref.fromTable, dialect)} DROP FOREIGN KEY ${q(fkName, dialect)};`;
  if (dialect === "oracle") return `ALTER TABLE ${q(ref.fromTable, dialect)} DROP CONSTRAINT ${q(fkName, dialect)};`;
  return null;
}

/** The migration of an engine that is not SQL — MongoDB gets one JSON command per line, Redis has nothing to deploy — or `null`. */
function nonSqlMigration(
  diff: MigrationDiff,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap,
): string | null {
  if (dialect === "mongodb") return generateMongoMigration(diff, resolutions);
  if (dialect === "redis") return `-- Redis stores keys, not tables: there is nothing to deploy\n`;
  return null;
}

/** The dropped tables (lower-case names) the answers keep in the database after all. */
export function keptTableNames(diff: MigrationDiff, resolutions: MigrationResolutionMap): Set<string> {
  return new Set(
    diff.tables
      .filter((t) => t.status === "dropped")
      .map((t) => t.name.toLowerCase())
      .filter((name) => resolutions[`table:${name}`]?.strategy === "KEEP_IN_DB"),
  );
}

/**
 * Generates an incremental SQL migration script from a MigrationDiff, applying the user's conflict
 * strategies and wrapping the statements in a transaction.
 *
 * That wrapping is a safety net for Postgres and SQLite, whose DDL is transactional. It is **not**
 * one for MySQL: each DDL statement implicitly commits, so a failure on statement 3 of 5 has
 * already applied 1-2. The wrapping is kept there only for consistent output across dialects.
 */
export function generateMigrationSql(
  diff: MigrationDiff,
  dialect: MigrationDialect,
  resolutions: MigrationResolutionMap = {},
): string {
  if (!diff.hasChanges) {
    return `-- No schema differences detected\n`;
  }
  const notSql = nonSqlMigration(diff, dialect, resolutions);
  if (notSql !== null) return notSql;

  const statements: string[] = [];

  // Transaction start
  if (dialect === "postgres") {
    statements.push("BEGIN;");
  } else if (dialect === "mysql") {
    statements.push("START TRANSACTION;");
  } else if (dialect === "sqlite" || dialect === "mssql") {
    statements.push("BEGIN TRANSACTION;");
  }
  // Oracle DDL autocommits and has no explicit transaction-start statement. BigQuery runs no DDL inside a transaction.

  // 0. Dropped Refs (Foreign Keys), before anything they hold on to goes: a column that is part of a foreign key
  // cannot be dropped first (BigQuery, MySQL, SQL Server refuse), nor a table it points at, and once its own table
  // is gone there is nothing left to alter. A table the answers keep in the database stays as it is, its foreign
  // keys too (Oracle refuses to touch its own internal tables' constraints: ORA-65040).
  const keptTables = keptTableNames(diff, resolutions);
  for (const ref of diff.refs.filter((r) => r.status === "dropped" && !keptTables.has(r.fromTable.toLowerCase()))) {
    const statement = dropForeignKeyStatement(ref, dialect);
    if (statement) statements.push(statement);
  }

  // 1. Dropped Tables
  for (const table of diff.tables.filter((t) => t.status === "dropped")) {
    const resKey = `table:${table.name.toLowerCase()}`;
    if (resolutions[resKey]?.strategy === "KEEP_IN_DB") {
      statements.push(`-- Kept table ${q(table.name, dialect)} per resolution choice`);
    } else {
      statements.push(generateDropTable(table.name, dialect));
    }
  }

  // 2. Added Tables
  for (const table of diff.tables.filter((t) => t.status === "added" && t.after)) {
    statements.push(generateCreateTable(table.after!, dialect, resolutions));
    // The table's own indexes come with it (a primary key is already in the `CREATE TABLE`; BigQuery has no secondary index).
    for (const idx of FLAT_SQL_DIALECTS.has(dialect) ? [] : table.addedIndexes.filter((i) => !i.pk)) {
      const colNames = idx.fieldIds.map((id) => table.after!.fields.find((f) => f.id === id)?.name ?? id);
      const idxName = idx.name || defaultIndexName(table.name, colNames, dialect);
      statements.push(generateCreateIndex(table.name, colNames, idxName, dialect, { unique: idx.unique }));
    }
  }

  // 3. Modified Tables (Columns & Indexes)
  const renames = chosenRenames(diff, resolutions);
  for (const table of diff.tables.filter((t) => t.status === "modified")) {
    // A column the answers rename is renamed, not dropped and added again: its data goes with it.
    const renamed = renames.get(table.name.toLowerCase()) ?? [];
    for (const { from, to } of renamed) statements.push(renameColumnStatement(table.name, from, to, dialect));
    const skip = new Set(
      renamed.flatMap(({ from, to }) => [`dropped:${from.toLowerCase()}`, `added:${to.toLowerCase()}`]),
    );
    // Dropped Indexes, before their columns: MySQL and Oracle drop an index along with its column (and then fail to
    // drop it again), SQL Server refuses to drop a column that has one.
    for (const idx of table.droppedIndexes) {
      // BigQuery and ClickHouse have no secondary index to drop or create.
      if (FLAT_SQL_DIALECTS.has(dialect)) continue;
      const idxName = idx.name || defaultIndexName(table.name, indexColumnNames(table.before!, idx), dialect);
      statements.push(dropIndexStatement(table.name, idxName, dialect));
    }

    for (const field of table.fields) {
      if (skip.has(`${field.status}:${field.name.toLowerCase()}`)) continue;
      const fieldStmts = generateFieldAlterations(table, field, dialect, resolutions);
      statements.push(...fieldStmts);
    }

    for (const column of newlyUniqueColumns(table)) {
      const statement = addUniqueStatement(table.name, column, dialect);
      if (statement) statements.push(statement);
    }

    // Added Indexes
    for (const idx of table.addedIndexes) {
      const targetTable = table.after!;
      const colNames = idx.fieldIds.map((id) => targetTable.fields.find((f) => f.id === id)?.name ?? id);
      const idxName = idx.name || defaultIndexName(table.name, colNames, dialect);
      statements.push(generateCreateIndex(table.name, colNames, idxName, dialect, { unique: idx.unique }));
    }
  }

  // 4. Added Refs (Foreign Keys)
  for (const ref of diff.refs.filter((r) => r.status === "added")) {
    const fkName = ref.name || fkFallbackName(ref.fromTable, ref.fromField, ref.toTable);
    if (dialect === "bigquery" && ref.fromTable === ref.toTable) {
      // See `schemaForDialect`: a deployment never gets here with one, a hand-made diff may.
      statements.push(
        `-- BigQuery refuses a foreign key from a table to itself: ${q(ref.fromTable, dialect)}.${q(ref.fromField, dialect)} is not declared`,
      );
    } else if (dialect !== "sqlite" && dialect !== "clickhouse") {
      statements.push(
        `ALTER TABLE ${q(ref.fromTable, dialect)} ADD CONSTRAINT ${q(fkName, dialect)} FOREIGN KEY (${q(ref.fromField, dialect)}) REFERENCES ${q(ref.toTable, dialect)} (${q(ref.toField, dialect)})${refActionClause(ref.after, dialect)}${dialect === "bigquery" ? " NOT ENFORCED" : ""};`,
      );
    }
  }

  // Transaction commit
  if (!FLAT_SQL_DIALECTS.has(dialect)) statements.push("COMMIT;");

  return statements.join("\n\n");
}
