import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import initSqlJs from "sql.js";
import { createStore } from "../server/lib/store.js";
import { newRoom } from "../server/lib/engine.js";
import { databaseSchema, migrateSqliteToPostgres, postgresSchemaSql, readSqliteSnapshot, storageTables } from "../server/lib/postgresMigration.js";

const url = process.env.TEST_DATABASE_URL;
async function fixture(fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "monopoly-pg-migrate-"));
  const file = path.join(directory, "game.sqlite");
  const schema = `migration_test_${randomUUID().replaceAll("-", "")}`;
  const pool = url ? new pg.Pool({ connectionString: url }) : null;
  try {
    if (pool) await pool.query(`CREATE SCHEMA ${schema}`);
    await fn({ directory, file, schema, pool });
  } finally {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await pool.end();
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
}
async function source(file) {
  const store = await createStore({ databaseUrl: null, file });
  try {
    for (const code of ["261218", "261219"]) {
      await store.mutate(code, () => ({ state: newRoom(code, "preserved-host-hash") }));
      await store.mutate(code, (s) => {
        s.players.employee = { id: "employee", nickname: "杰菲粉丝", team: "east", tokenHash: "preserved-player-hash" };
        s.players.removed = { id: "removed", nickname: "旧玩家", team: "ssc", removed: true };
        s.questions.push({ id: "custom", tile: 0, text: "自定义题目", options: { A: "甲", B: "乙", C: "丙", D: "丁" }, answer: "B", explanation: "保留解析" });
        s.teams.east.position = 9;
      });
    }
  } finally { await store.close(); }
  // Historical rows not present in current room JSON must also migrate.
  const SQL = await initSqlJs();
  const db = new SQL.Database(await fs.readFile(file));
  try {
    db.run("INSERT INTO answers(id,room_code,data) VALUES(?,?,?)", ["old-vote", "261218", JSON.stringify({ quizId: "old-quiz", playerId: "employee", questionId: "old-question", option: "C", at: Date.now() })]);
    db.run("INSERT INTO game_events(id,room_code,data,before_state,after_state) VALUES(?,?,?,?,?)", ["old-event", "261218", JSON.stringify({ type: "historical", at: Date.now() }), JSON.stringify({ phase: "before" }), JSON.stringify({ phase: "after" })]);
    await fs.writeFile(file, db.export());
  } finally { db.close(); }
}

test("migration validates SQLite structure and rejects unsafe schema names", async () => {
  assert.throws(() => databaseSchema("public;DROP SCHEMA public"));
  await fixture(async ({ file }) => {
    await fs.writeFile(file, "invalid");
    await assert.rejects(readSqliteSnapshot(file), /不是有效SQLite/);
    await source(file + ".valid");
    const snapshot = await readSqliteSnapshot(file + ".valid");
    assert.equal(snapshot.counts.game_rooms, 2);
    assert.equal(snapshot.tables.answers[0].data.option, "C");
  });
});

test("PostgreSQL migration preserves all rooms, credentials, custom questions and history; restart never reimports stale SQLite", { skip: !url }, async () => {
  await fixture(async ({ file, schema, pool }) => {
    await source(file);
    const before = await fs.readFile(file);
    const expected = await readSqliteSnapshot(file);
    const concurrent = await Promise.all([
      migrateSqliteToPostgres({ pool, file, schema }),
      migrateSqliteToPostgres({ pool, file, schema }),
    ]);
    assert.deepEqual(concurrent.map((r) => r.status).sort(), ["already_migrated", "migrated"]);
    const result = concurrent.find((r) => r.status === "migrated");
    assert.equal(result.status, "migrated");
    assert.deepEqual(result.counts, expected.counts);
    assert.deepEqual(await fs.readFile(result.backup), before);
    assert.equal((await fs.stat(result.backup)).mode & 0o777, 0o600);
    assert.deepEqual(await fs.readFile(file), before);
    for (const [table, columns] of Object.entries(storageTables)) {
      const actual = (await pool.query(`SELECT ${columns.join(",")} FROM ${schema}.${table} ORDER BY ${columns[0]}`)).rows;
      if (table === "game_rooms") actual.forEach((row) => { row.version = Number(row.version); });
      assert.deepEqual(actual, expected.tables[table]);
    }
    const store = await createStore({ databaseUrl: url, file, schema, migrateSqlite: true });
    try {
      await store.mutate("261218", (s) => { s.round = 8; });
      assert.equal((await store.read("261218")).hostHash, "preserved-host-hash");
    } finally { await store.close(); }
    // Idempotence must not depend on the old file continuing to exist.
    await fs.unlink(file);
    const restarted = await createStore({ databaseUrl: url, file, schema, migrateSqlite: true });
    try { assert.equal((await restarted.read("261218")).round, 8); }
    finally { await restarted.close(); }
  });
});

test("PostgreSQL migration refuses occupied destinations and rolls back malformed source rows", { skip: !url }, async () => {
  await fixture(async ({ file, schema, pool }) => {
    await source(file);
    await pool.query(await postgresSchemaSql(schema));
    await pool.query(`INSERT INTO ${schema}.game_rooms(code,version,state) VALUES('999999',1,'{}')`);
    await assert.rejects(migrateSqliteToPostgres({ pool, file, schema }), /已有游戏数据/);
    assert.equal((await pool.query(`SELECT code FROM ${schema}.game_rooms`)).rows[0].code, "999999");
    await pool.query(`DELETE FROM ${schema}.game_rooms`);
    const SQL = await initSqlJs();
    const db = new SQL.Database(await fs.readFile(file));
    db.run("INSERT INTO answers(id,room_code,data) VALUES(?,?,?)", ["invalid-option", "261218", '{"option":"E"}']);
    await fs.writeFile(file, db.export());
    db.close();
    const before = await fs.readFile(file);
    await assert.rejects(migrateSqliteToPostgres({ pool, file, schema }), (e) => e.code === "23514");
    for (const table of Object.keys(storageTables))
      assert.equal((await pool.query(`SELECT count(*)::int n FROM ${schema}.${table}`)).rows[0].n, 0);
    assert.equal((await pool.query("SELECT to_regclass($1) AS name", [`${schema}.game_storage_migrations`])).rows[0].name, null);
    assert.deepEqual(await fs.readFile(file), before);
  });
});
