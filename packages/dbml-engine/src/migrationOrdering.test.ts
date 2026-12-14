import { test } from "node:test";
import assert from "node:assert/strict";
import type { Field, Project, Table } from "@nebuladb/shared";
import { diffTargetAgainstLive } from "./migrationDiff.js";
import { generateMigrationSql, type MigrationDialect } from "./migrationGenerator.js";
import { generateRollbackSql } from "./rollbackGenerator.js";

const table = (name: string, fields: Partial<Field>[], indexed: string[] = []): Table => ({
  id: name,
  name,
  fields: [{ name: "id", pk: true }, ...fields].map((f) => ({ type: "int", ...f, id: `${name}.${f.name}` }) as Field),
  indexes: indexed.map((column) => ({ id: column, fieldIds: [`${name}.${column}`] })),
  position: { x: 0, y: 0 },
  detailLevel: "standard",
});

const project = (tables: Table[], linked?: { from: string; to: string }): Project => ({
  id: "p",
  name: "P",
  tables,
  refs: linked
    ? [
        {
          id: "r",
          from: { tableId: "orders", fieldId: `orders.${linked.from}` },
          to: { tableId: "users", fieldId: `users.${linked.to}` },
          cardinality: "one-to-many",
        },
      ]
    : [],
  enums: [],
  zones: [],
  stickyNotes: [],
  tableGroups: [],
});

const forward = (before: Project, after: Project, dialect: MigrationDialect) =>
  generateMigrationSql(diffTargetAgainstLive(before, after, dialect), dialect);
const backward = (before: Project, after: Project, dialect: MigrationDialect) =>
  generateRollbackSql(diffTargetAgainstLive(before, after, dialect), dialect).sql;

/** Each fragment is there, after the one before it. */
function inOrder(sql: string, ...fragments: string[]) {
  let at = -1;
  for (const fragment of fragments) {
    const found = sql.indexOf(fragment, at + 1);
    assert.ok(found > at, `${fragment} is missing or out of order in:\n${sql}`);
    at = found;
  }
}

const bare = project([table("users", []), table("orders", [])]);
const linked = project([table("users", []), table("orders", [{ name: "user_id" }])], { from: "user_id", to: "id" });

test("a dropped table's foreign key goes while the table is still there", () => {
  inOrder(forward(linked, project([table("users", [])]), "mysql"), "DROP FOREIGN KEY", "DROP TABLE");
});

test("a rollback removes the keys and indexes before what they hold on to", () => {
  inOrder(backward(bare, linked, "mysql"), "DROP FOREIGN KEY", "DROP COLUMN");
  inOrder(backward(project([table("users", [])]), linked, "postgres"), "DROP CONSTRAINT", "DROP TABLE");
  const indexed = project([table("orders", [{ name: "a" }], ["a"])]);
  inOrder(backward(project([table("orders", [])]), indexed, "mysql"), "DROP INDEX `idx_orders_a`", "DROP COLUMN");
  inOrder(forward(indexed, project([table("orders", [])]), "mssql"), "DROP INDEX [idx_orders_a]", "DROP COLUMN");
});

test("an existing column made unique is constrained before a key points at it", () => {
  const before = project([table("users", [{ name: "code" }]), table("orders", [{ name: "c" }])]);
  const after = project([table("users", [{ name: "code", unique: true }]), table("orders", [{ name: "c" }])], {
    from: "c",
    to: "code",
  });
  inOrder(forward(before, after, "postgres"), 'ADD CONSTRAINT "uq_users_code" UNIQUE', "FOREIGN KEY");
});

test("a change of nullability or default alone reaches MySQL and SQL Server", () => {
  const plain = project([table("orders", [{ name: "a" }])]);
  const required = project([table("orders", [{ name: "a", notNull: true }])]);
  const defaulted = project([table("orders", [{ name: "a", default: "5" }])]);
  assert.match(forward(plain, required, "mysql"), /MODIFY COLUMN `a` int NOT NULL;/);
  assert.match(forward(plain, defaulted, "mssql"), /ADD DEFAULT 5 FOR \[a\];/);
  inOrder(forward(defaulted, project([table("orders", [])]), "mssql"), "sys.default_constraints", "DROP COLUMN");
});

test("a type and a NOT NULL changing together both reach PostgreSQL", () => {
  const sql = forward(
    project([table("orders", [{ name: "a" }])]),
    project([table("orders", [{ name: "a", type: "bigint", notNull: true }])]),
    "postgres",
  );
  inOrder(sql, "TYPE bigint", "SET NOT NULL");
});

test("an Oracle rollback starts no transaction", () => {
  assert.doesNotMatch(backward(bare, linked, "oracle"), /BEGIN/);
});
