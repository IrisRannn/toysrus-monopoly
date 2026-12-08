import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import initSqlJs from "sql.js";

export const storageTables = {
  game_rooms: ["code", "version", "state"],
  teams: ["id", "room_code", "data"],
  players: ["id", "room_code", "data"],
  questions: ["id", "room_code", "data"],
  answers: ["id", "room_code", "data"],
  game_events: ["id", "room_code", "data", "before_state", "after_state"],
  game_turns: ["id", "room_code", "data"],
};
const jsonColumns = new Set(["state", "data", "before_state", "after_state"]);
const migrationId = "sqlite-to-postgres-v1";

export function databaseSchema(schema = "public") {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema) || schema.startsWith("pg_"))
    throw new Error("数据库schema名称无效");
  return schema;
}

// One source of truth for the public schema and isolated integration tests.
export async function postgresSchemaSql(schema = "public") {
  databaseSchema(schema);
  const sql = await fs.readFile(new URL("../../supabase/migrations/202611020001_game.sql", import.meta.url), "utf8");
  return sql.replace(/^BEGIN;\s*/m, "").replace(/^COMMIT;\s*/m, "").replaceAll("public.", `${schema}.`);
}

export async function readSqliteSnapshot(file) {
  const bytes = await fs.readFile(file);
  if (bytes.subarray(0, 16).toString() !== "SQLite format 3\0")
    throw new Error("迁移源不是有效SQLite文件，未切换数据库");
  const SQL = await initSqlJs();
  const db = new SQL.Database(bytes);
  try {
    if (db.exec("PRAGMA integrity_check")[0]?.values[0]?.[0] !== "ok")
      throw new Error("SQLite完整性检查失败，未切换数据库");
    const tables = {};
    for (const [name, columns] of Object.entries(storageTables)) {
      const result = db.exec(`SELECT ${columns.join(",")} FROM ${name} ORDER BY ${columns[0]}`)[0];
      tables[name] = (result?.values || []).map((row) => Object.fromEntries(
        columns.map((column, i) => [column, jsonColumns.has(column) && row[i] !== null ? JSON.parse(row[i]) : row[i]]),
      ));
    }
    if (!tables.game_rooms.length)
      throw new Error("迁移源没有房间，拒绝用空库替换现有游戏");
    const codes = new Set(tables.game_rooms.map((room) => room.code));
    for (const { code, version, state } of tables.game_rooms) {
      if (!/^\d{6}$/.test(code) || version < 1 || state?.code !== code || state.version !== version ||
        !state.hostHash || !state.teams || !state.players || !Array.isArray(state.questions) || !Array.isArray(state.events))
        throw new Error("迁移源房间结构无效，未切换数据库");
    }
    for (const [name, rows] of Object.entries(tables))
      if (name !== "game_rooms" && rows.some((row) => !codes.has(row.room_code)))
        throw new Error(`迁移源${name}存在无归属记录，未切换数据库`);
    return {
      bytes, tables,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      counts: Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length])),
    };
  } finally {
    db.close();
  }
}

async function saveBackup(snapshot, file) {
  const directory = path.join(path.dirname(path.resolve(file)), "backups");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const backup = path.join(directory, `before-postgres-${Date.now()}-${snapshot.sha256.slice(0, 12)}.sqlite`);
  const handle = await fs.open(backup, "wx", 0o600);
  try {
    await handle.writeFile(snapshot.bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const saved = await fs.readFile(backup);
  if (!saved.equals(snapshot.bytes)) throw new Error("迁移前备份校验失败");
  return backup;
}

// Run only after the old single-instance service has stopped writing SQLite.
// Schema creation, every historical row, validation and the marker commit together.
export async function migrateSqliteToPostgres({ pool, file, schema = "public" }) {
  databaseSchema(schema);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`monopoly:migrate:${schema}`]);
    const exists = (await client.query("SELECT to_regclass($1) AS name", [`${schema}.game_storage_migrations`])).rows[0].name;
    if (exists) {
      const completed = (await client.query(`SELECT details FROM ${schema}.game_storage_migrations WHERE id=$1`, [migrationId])).rows[0];
      if (completed) {
        await client.query("COMMIT");
        return { status: "already_migrated", ...completed.details };
      }
    }
    // Refuse any nonempty destination, even if only one game table exists there.
    for (const table of Object.keys(storageTables)) {
      const exists = (await client.query("SELECT to_regclass($1) AS name", [`${schema}.${table}`])).rows[0].name;
      if (exists && (await client.query(`SELECT 1 FROM ${schema}.${table} LIMIT 1`)).rows.length)
        throw new Error("目标数据库已有游戏数据，拒绝覆盖；原SQLite未修改");
    }
    const snapshot = await readSqliteSnapshot(file);
    const backup = await saveBackup(snapshot, file);
    await client.query(await postgresSchemaSql(schema));
    for (const [table, columns] of Object.entries(storageTables)) {
      const rows = snapshot.tables[table];
      for (let start = 0; start < rows.length; start += 100) {
        const values = [], placeholders = [];
        for (const row of rows.slice(start, start + 100)) {
          placeholders.push(`(${columns.map((column) => {
            values.push(jsonColumns.has(column) && row[column] !== null ? JSON.stringify(row[column]) : row[column]);
            return `$${values.length}`;
          }).join(",")})`);
        }
        await client.query(`INSERT INTO ${schema}.${table}(${columns.join(",")}) VALUES ${placeholders.join(",")}`, values);
      }
      const actual = (await client.query(`SELECT ${columns.join(",")} FROM ${schema}.${table}`)).rows;
      const expected = new Map(rows.map((row) => [row[columns[0]], row]));
      if (actual.length !== rows.length || actual.some((row) => {
        // pg returns bigint room versions as strings; JSONB key order is immaterial.
        if (table === "game_rooms") row.version = Number(row.version);
        return !isDeepStrictEqual(row, expected.get(row[columns[0]]));
      })) throw new Error(`${table}迁移校验失败，事务已取消；原SQLite未修改`);
    }
    const details = {
      sourceSha256: snapshot.sha256, backup, counts: snapshot.counts,
      rooms: snapshot.tables.game_rooms.map(({ code, version }) => ({ code, version })),
      completedAt: new Date().toISOString(),
    };
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.game_storage_migrations(id text PRIMARY KEY, details jsonb NOT NULL)`);
    await client.query(`REVOKE ALL ON ${schema}.game_storage_migrations FROM PUBLIC`);
    await client.query(`INSERT INTO ${schema}.game_storage_migrations(id,details) VALUES($1,$2)`, [migrationId, JSON.stringify(details)]);
    await client.query("COMMIT");
    // Do not remove or modify the SQLite file: it is the pre-cutover recovery copy.
    return { status: "migrated", ...details };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
