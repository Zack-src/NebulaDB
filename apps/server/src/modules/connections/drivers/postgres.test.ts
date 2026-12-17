import test from "node:test";
import pg from "pg";
import assert from "node:assert/strict";
import { TEST_DB_HINT } from "./testDbAvailability.js";
import { useTestDatabase } from "../../../infrastructure/testDatabase.js";
import { diffTargetAgainstLive, generateMigrationSql } from "@nebuladb/dbml-engine";
import type { Project } from "@nebuladb/shared";

// `riskAnalysis.ts` reaches `infrastructure/db.ts`, and importing that connects: it needs
// NebulaDB's own database — not to be confused with the target this file deploys to.
await useTestDatabase("postgresdriver");

const { PostgresDriver } = await import("./postgres.js");
const { analyzeDeploymentRisks, resolutionKeyOf } = await import("../riskAnalysis.js");

// Matches docker-compose.test.yml's `nebuladb-test-postgres` service.
// Override via env if you're pointing this at a differently-configured
// throwaway instance.
const config = {
  id: "test-conn",
  projectId: "p1",
  name: "Test Postgres",
  engine: "postgres" as const,
  host: process.env.NEBULADB_TEST_PG_HOST || "localhost",
  port: Number(process.env.NEBULADB_TEST_PG_PORT || 55432),
  database: process.env.NEBULADB_TEST_PG_DATABASE || "nebuladb_test",
  user: process.env.NEBULADB_TEST_PG_USER || "nebuladb_test",
  password: process.env.NEBULADB_TEST_PG_PASSWORD || "nebuladb_test",
};

test("PostgresDriver connects, introspects, measures risks, deploys migrations", async (t) => {
  const driver = new PostgresDriver(config);

  // testConnection() swallows connection failures into `.error` rather than
  // throwing, so "nothing's listening" is detected from that instead of a
  // thrown error's `.code`.
  const connTest = await driver.testConnection();
  if (!connTest.ok) {
    await driver.close().catch(() => {});
    t.skip(
      `no Postgres test container reachable at ${config.host}:${config.port} (${TEST_DB_HINT}): ${connTest.error}`,
    );
    return;
  }

  try {
    // 1. Connection metadata
    assert.equal(connTest.ok, true);
    assert.ok(connTest.version?.toLowerCase().includes("postgresql"));
    assert.equal(connTest.database, config.database);

    // 2. Start from a clean slate — a re-run against a persistent instance
    // shouldn't trip over the previous run's tables.
    await driver.executeMigration(`DROP TABLE IF EXISTS users CASCADE;`);

    // 3. Deploy an initial schema + seed data, exactly the path
    // apply-deployment drives (BEGIN ... COMMIT wrapped generated SQL).
    const initial = await driver.executeMigration(`
      BEGIN;
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT
      );
      INSERT INTO users (name, email) VALUES ('Alice', 'alice@test.com'), ('Bob', 'bob@test.com');
      COMMIT;
    `);
    assert.equal(initial.success, true);

    // 4. Introspect it back
    const schema = await driver.introspectSchema();
    const users = schema.tables.find((tbl) => tbl.name === "users");
    assert.ok(users, "introspection should find the users table");
    assert.equal(users!.fields.length, 3);
    assert.ok(users!.fields.find((f) => f.name === "id" && f.pk));

    // 5. Diff the live DB against a target project that drops the `email`
    // column, and confirm the risk engine flags the data loss with samples —
    // the exact plan-deployment path the app takes before letting a human
    // pick a resolution strategy.
    const targetProject: Project = {
      ...schema,
      tables: [
        {
          ...users!,
          fields: users!.fields.filter((f) => f.name !== "email"),
        },
      ],
    };
    const diff = diffTargetAgainstLive(schema, targetProject);
    assert.equal(diff.hasChanges, true);

    const risks = await analyzeDeploymentRisks(driver, diff, "postgres");
    const dropRisk = risks.find((r) => r.type === "DROP_COLUMN_WITH_DATA");
    assert.ok(dropRisk, "dropping a populated column should be flagged as a risk");
    assert.equal(dropRisk!.affectedRowCount, 2);
    assert.equal("sampleData" in dropRisk!, false, "a count, never the rows themselves");

    // 6. Generate the real migration SQL for that diff and actually apply it
    // end-to-end (apply-deployment's exact call sequence), then confirm the
    // live schema reflects it.
    const sql = generateMigrationSql(diff, "postgres", {
      [resolutionKeyOf(dropRisk!)]: { strategy: "DROP_DATA_CONFIRMED" },
    });
    const applied = await driver.executeMigration(sql);
    assert.equal(applied.success, true, applied.error ?? "migration should have succeeded");
    assert.ok(applied.executedStatements > 0);

    const afterSchema = await driver.introspectSchema();
    const usersAfter = afterSchema.tables.find((tbl) => tbl.name === "users");
    assert.ok(usersAfter);
    assert.ok(!usersAfter!.fields.find((f) => f.name === "email"), "email column should be gone after deployment");

    // 7. A migration with a deliberately invalid statement should fail
    // cleanly and leave the connection usable afterwards (executeMigration's
    // own ROLLBACK-on-error path).
    const broken = await driver.executeMigration(
      `BEGIN; ALTER TABLE users ADD COLUMN "bogus" NOPE_NOT_A_TYPE; COMMIT;`,
    );
    assert.equal(broken.success, false);
    assert.ok(broken.error);

    const stillWorks = await driver.testConnection();
    assert.equal(stillWorks.ok, true);
  } finally {
    await driver.executeMigration(`DROP TABLE IF EXISTS users CASCADE;`).catch(() => {});
    await driver.close();
  }
});

test("PostgresDriver introspects the indexes made on their own, not the keys", async (t) => {
  const driver = new PostgresDriver(config);
  const connTest = await driver.testConnection();
  if (!connTest.ok) {
    await driver.close().catch(() => {});
    t.skip(
      `no Postgres test container reachable at ${config.host}:${config.port} (${TEST_DB_HINT}): ${connTest.error}`,
    );
    return;
  }
  try {
    await driver.executeMigration(`DROP TABLE IF EXISTS idx_accounts`);
    const created = await driver.executeMigration(`
      BEGIN;
      CREATE TABLE idx_accounts (
        id SERIAL PRIMARY KEY,
        email TEXT UNIQUE,
        org_id INTEGER,
        slug TEXT,
        created_at TIMESTAMP
      );
      CREATE INDEX idx_accounts_org_created ON idx_accounts (org_id, created_at);
      CREATE UNIQUE INDEX idx_accounts_org_slug ON idx_accounts (org_id, slug);
      CREATE INDEX idx_accounts_lower_slug ON idx_accounts (lower(slug));
      CREATE INDEX idx_accounts_partial ON idx_accounts (org_id) WHERE slug IS NOT NULL;
      COMMIT;
    `);
    assert.equal(created.success, true, created.error ?? "");

    const schema = await driver.introspectSchema();
    const table = schema.tables.find((tbl) => tbl.name === "idx_accounts");
    assert.ok(table);
    assert.deepEqual(
      table.indexes
        .map((i) => ({ fieldIds: i.fieldIds, unique: !!i.unique }))
        .sort((a, b) => a.fieldIds.join().localeCompare(b.fieldIds.join())),
      [
        { fieldIds: ["idx_accounts.org_id", "idx_accounts.created_at"], unique: false },
        { fieldIds: ["idx_accounts.org_id", "idx_accounts.slug"], unique: true },
      ].sort((a, b) => a.fieldIds.join().localeCompare(b.fieldIds.join())),
      "the primary key and the UNIQUE column are not indexes",
    );
    assert.equal(table.fields.find((f) => f.name === "id")?.pk, true);
    assert.equal(table.fields.find((f) => f.name === "email")?.unique, true);
    assert.equal(table.fields.find((f) => f.name === "slug")?.unique, undefined);

    // The project names its indexes its own way: only columns and uniqueness are compared, so nothing is left to deploy.
    const target: Project = {
      ...schema,
      tables: schema.tables.map((tbl) => ({
        ...tbl,
        indexes: tbl.indexes.map((i, n) => ({ ...i, id: `p${n}`, name: `idx_${tbl.name}_${n}` })),
      })),
    };
    assert.equal(diffTargetAgainstLive(schema, target).hasChanges, false);
  } finally {
    await driver.executeMigration(`DROP TABLE IF EXISTS idx_accounts`).catch(() => {});
    await driver.close();
  }
});

// Adding a column to a schema that already has foreign keys must plan that column and nothing else: a key read
// back wrong shows up as one to create again, or to drop.
test("PostgresDriver reads existing foreign keys as they are", async (t) => {
  const database = "nebuladb_test_fk_introspection";
  const role = "nebuladb_test_fk_role";
  const admin = new pg.Client({ ...config });
  try {
    await admin.connect();
  } catch (err) {
    t.skip(`no Postgres test container reachable at ${config.host}:${config.port} (${TEST_DB_HINT}): ${err}`);
    return;
  }
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.query(`CREATE DATABASE ${database}`);
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'fk_test'`);
  const owner = new pg.Client({ ...config, database });
  await owner.connect();

  const read = async (as: { user: string; password: string }) => {
    const driver = new PostgresDriver({ ...config, ...as, database });
    try {
      return await driver.introspectSchema();
    } finally {
      await driver.close();
    }
  };
  const keysOf = (project: Project) =>
    project.refs.map((ref) => `${ref.name}: ${ref.from.fieldId} -> ${ref.to.fieldId}`).sort();
  const reset = (ddl: string) =>
    owner.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT ALL ON SCHEMA public TO public; ${ddl}`);

  try {
    await t.test("two tables with a foreign key of the same name", async () => {
      await reset(`
        CREATE TABLE users (id int PRIMARY KEY);
        CREATE TABLE teams (id int PRIMARY KEY);
        CREATE TABLE orders (id int PRIMARY KEY, user_id int CONSTRAINT fk_owner REFERENCES users (id));
        CREATE TABLE posts (id int PRIMARY KEY, team_id int CONSTRAINT fk_owner REFERENCES teams (id));`);
      assert.deepEqual(keysOf(await read(config)), [
        "fk_owner: orders.user_id -> users.id",
        "fk_owner: posts.team_id -> teams.id",
      ]);
    });

    await t.test("a composite foreign key pairs its columns by position", async () => {
      await reset(`
        CREATE TABLE p (a int, b int, PRIMARY KEY (a, b));
        CREATE TABLE c (x int, y int, CONSTRAINT fk_c FOREIGN KEY (y, x) REFERENCES p (b, a));`);
      assert.deepEqual(keysOf(await read(config)), ["fk_c: c.x -> p.a", "fk_c: c.y -> p.b"]);
    });

    await t.test("a foreign key to a table owned by another role is not planned again", async () => {
      await reset(`
        CREATE TABLE users (id int PRIMARY KEY);
        GRANT SELECT, REFERENCES ON users TO ${role};
        CREATE TABLE orders (id int PRIMARY KEY, user_id int CONSTRAINT fk_orders_user REFERENCES users (id));
        ALTER TABLE orders OWNER TO ${role};`);
      const live = await read({ user: role, password: "fk_test" });
      assert.deepEqual(keysOf(live), ["fk_orders_user: orders.user_id -> users.id"]);

      const target = await read(config);
      target.tables
        .find((table) => table.name === "orders")!
        .fields.push({ id: "orders.note", name: "note", type: "text" });
      const diff = diffTargetAgainstLive(live, target, "postgres");
      assert.deepEqual(diff.refs, []);
      assert.doesNotMatch(generateMigrationSql(diff, "postgres"), /FOREIGN KEY|DROP CONSTRAINT/);
    });
  } finally {
    await owner.end();
    await admin.query(`DROP DATABASE ${database}`);
    await admin.query(`DROP ROLE ${role}`);
    await admin.end();
  }
});
