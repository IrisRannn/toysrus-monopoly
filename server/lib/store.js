import fs from "node:fs";
import path from "node:path";
import initSqlJs from "sql.js";
import pg from "pg";
import { GameError } from "./engine.js";
import { databaseSchema, migrateSqliteToPostgres } from "./postgresMigration.js";
const encoded = (x) => JSON.stringify(x);
const decoded = (x) => (typeof x === "string" ? JSON.parse(x) : x);
const projections = [
  "teams",
  "players",
  "questions",
  "answers",
  "game_events",
  "game_turns",
];
export const sqliteSchema = `
CREATE TABLE IF NOT EXISTS game_rooms (code TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS game_events (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL, before_state TEXT, after_state TEXT);
CREATE TABLE IF NOT EXISTS game_turns (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
`;
function rows(s) {
  return {
    teams: Object.values(s.teams).map((x) => [`${s.code}:${x.id}`, x]),
    players: Object.values(s.players).map((x) => [x.id, x]),
    questions: s.questions.map((x) => [x.id, x]),
    answers: s.quiz
      ? Object.entries(s.quiz.answers).map(([id, a]) => [
          `${s.quiz.id}:${id}`,
          {
            ...a,
            playerId: id,
            questionId: s.quiz.question.id,
            quizId: s.quiz.id,
            team: s.currentTeam,
          },
        ])
      : [],
    game_events: s.events.map((e) => [e.id, e]),
    game_turns: [
      [
        `${s.code}:${s.turnId}`,
        {
          turnId: s.turnId,
          team: s.currentTeam,
          round: s.round,
          dice: s.dice,
          phase: s.phase,
        },
      ],
    ],
  };
}
function auditState(s) {
  return s
    ? {
        status: s.status,
        phase: s.phase,
        teams: s.teams,
        turnId: s.turnId,
        currentTeam: s.currentTeam,
        dice: s.dice,
        quiz: s.quiz
          ? {
              id: s.quiz.id,
              submitted: Object.keys(s.quiz.answers).length,
              result: s.quiz.result,
            }
          : null,
      }
    : null;
}
function differences(s, before) {
  const afterRows = rows(s),
    beforeRows = before ? rows(before) : {},
    out = [];
  for (const table of projections) {
    const old = new Map(
      (beforeRows[table] || []).map(([id, row]) => [id, encoded(row)]),
    );
    for (const [id, row] of afterRows[table])
      if (encoded(row) !== old.get(id))
        out.push([table, `${s.code}:${id}`, row]);
    // Keep historical answers/turns/events; questions are explicitly removable.
    if (table === "questions")
      for (const id of old.keys())
        if (!afterRows[table].some(([key]) => key === id))
          out.push([table, `${s.code}:${id}`, null]);
  }
  return out;
}
async function writePostgresProjections(client, schema, next, previous, audits) {
  const changes = differences(next, previous);
  for (const table of projections) {
    const rows = changes.filter(([name, , data]) => name === table && data !== null);
    const deleted = changes.filter(([name, , data]) => name === table && data === null).map(([, id]) => id);
    if (deleted.length)
      await client.query(`DELETE FROM ${schema}.${table} WHERE room_code=$1 AND id=ANY($2::text[])`, [next.code, deleted]);
    for (let offset = 0; offset < rows.length; offset += 100) {
      const values = [];
      const placeholders = rows.slice(offset, offset + 100).map(([, id, data]) => {
        const fields = [id, next.code, encoded(data)];
        if (table === "game_events") {
          const audit = audits.get(data.id) || { before: auditState(previous), after: auditState(next) };
          fields.push(encoded(audit.before), encoded(audit.after));
        }
        return `(${fields.map((value) => { values.push(value); return `$${values.length}`; }).join(",")})`;
      });
      const columns = table === "game_events" ? "id,room_code,data,before_state,after_state" : "id,room_code,data";
      const conflict = table === "game_events" ? "DO NOTHING" : "DO UPDATE SET data=EXCLUDED.data";
      await client.query(`INSERT INTO ${schema}.${table}(${columns}) VALUES ${placeholders.join(",")} ON CONFLICT(id) ${conflict}`, values);
    }
  }
}
export async function createStore({
  databaseUrl = process.env.DATABASE_URL,
  file = process.env.DATA_FILE || "data/game.sqlite",
  schema = "public",
  migrateSqlite = process.env.MIGRATE_SQLITE_TO_POSTGRES === "true",
} = {}) {
  databaseSchema(schema);
  if (migrateSqlite && !databaseUrl)
    throw new Error("迁移需要DATABASE_URL，未切换数据库");
  const queues = new Map();
  const queue = (code, fn) => {
    const previous = queues.get(code) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    queues.set(code, next);
    void next
      .finally(() => {
        if (queues.get(code) === next) queues.delete(code);
      })
      .catch(() => {});
    return next;
  };
  if (databaseUrl) {
    const pool = new pg.Pool({
      connectionString: databaseUrl, max: 8,
      connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
    });
    pool.on("error", (error) => console.error("PostgreSQL idle connection error:", error.code || "unknown"));
    try {
      if (migrateSqlite) {
        const result = await migrateSqliteToPostgres({ pool, file, schema });
        console.log("Storage migration:", JSON.stringify(result));
      }
      await pool.query(`SELECT code FROM ${schema}.game_rooms LIMIT 1`);
    } catch (error) {
      await pool.end();
      throw error;
    }
    const pending = new Map();
    let closing = false, closePromise;
    const transaction = async (code, jobs) => {
      const measured = jobs.some((job) => job.timing);
      const started = measured ? performance.now() : 0;
      const client = await pool.connect();
      const connected = measured ? performance.now() : 0;
      try {
        await client.query("BEGIN");
        // Serialize both batched votes and ordinary commands across connections.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${schema}:${code}`]);
        const { rows } = await client.query(`SELECT state FROM ${schema}.game_rooms WHERE code=$1 FOR UPDATE`, [code]);
        const loaded = measured ? performance.now() : 0;
        const previous = rows[0] ? decoded(rows[0].state) : null;
        let current = previous, changed = false;
        const outcomes = [], audits = new Map();
        for (const job of jobs) {
          // A rejected command cannot leave partial edits in the next request's state.
          const candidate = current ? structuredClone(current) : null;
          try {
            const result = job.fn(candidate);
            const next = result?.state ?? candidate;
            if (next) {
              next.version = (current?.version ?? 0) + 1;
              const existing = new Set((current?.events || []).map((e) => e.id));
              const before = auditState(current), after = auditState(next);
              for (const event of next.events)
                if (!existing.has(event.id)) audits.set(event.id, { before, after });
              current = next;
              changed = true;
            }
            outcomes.push({ ok: true, value: result?.value });
          } catch (error) {
            outcomes.push({ ok: false, error });
          }
        }
        const applied = measured ? performance.now() : 0;
        if (changed) {
          await client.query(
            `INSERT INTO ${schema}.game_rooms(code,version,state) VALUES($1,$2,$3) ON CONFLICT(code) DO UPDATE SET version=EXCLUDED.version,state=EXCLUDED.state`,
            [code, current.version, encoded(current)],
          );
          await writePostgresProjections(client, schema, current, previous, audits);
        }
        const written = measured ? performance.now() : 0;
        await client.query("COMMIT");
        if (measured) {
          const committed = performance.now();
          for (const { timing } of jobs) {
            if (!timing) continue;
            Object.assign(timing, {
              batchSize: jobs.length,
              queueMs: started - timing.received,
              poolMs: connected - started,
              readMs: loaded - connected,
              applyMs: applied - loaded,
              writeMs: written - applied,
              commitMs: committed - written,
              committed,
            });
          }
        }
        // Every successful member sees the final durable snapshot. No member is
        // acknowledged until the whole transaction (including audits) commits.
        return outcomes.map((outcome) => ({ ...outcome, state: current }));
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    const flush = (code) => {
      const batch = pending.get(code);
      if (!batch) return;
      pending.delete(code);
      clearTimeout(batch.timer);
      void queue(code, () => transaction(code, batch.jobs)).then(
        (outcomes) => outcomes.forEach((outcome, i) => !outcome.ok
          ? batch.jobs[i].reject(outcome.error)
          : batch.jobs[i].resolve(outcome.value ?? outcome.state)),
        (error) => batch.jobs.forEach((job) => job.reject(error)),
      );
    };
    return {
      kind: "postgresql",
      async read(code) {
        const { rows } = await pool.query(
          `SELECT state FROM ${schema}.game_rooms WHERE code=$1`,
          [code],
        );
        return rows[0] ? decoded(rows[0].state) : null;
      },
      async codes() {
        return (
          await pool.query(`SELECT code FROM ${schema}.game_rooms`)
        ).rows.map((x) => x.code);
      },
      mutate(code, fn, { batch = false, timing } = {}) {
        if (closing) return Promise.reject(new Error("数据库正在关闭"));
        if (!batch) {
          // Host actions and the deadline timer are barriers: all earlier batched requests
          // enter the durable queue before close/reveal/pause/reset can run.
          flush(code);
          return queue(code, () => transaction(code, [{ fn }])).then(([outcome]) => {
            if (!outcome.ok) throw outcome.error;
            return outcome.value ?? outcome.state;
          });
        }
        return new Promise((resolve, reject) => {
          let group = pending.get(code);
          if (!group) {
            group = { jobs: [], timer: setTimeout(() => flush(code), 20) };
            pending.set(code, group);
          }
          group.jobs.push({ fn, resolve, reject, timing });
          if (group.jobs.length >= 64) flush(code);
        });
      },
      close() {
        if (!closePromise) {
          closing = true;
          for (const code of pending.keys()) flush(code);
          closePromise = Promise.allSettled([...queues.values()]).then(() => pool.end());
        }
        return closePromise;
      },
    };
  }
  const SQL = await initSqlJs(),
    absolute = path.resolve(file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  // An operator can stage a complete backup beside the database and restart.
  // Validate it before touching the live file; consume the restore only once.
  const pendingRestore = absolute + ".restore";
  if (fs.existsSync(pendingRestore)) {
    const bytes = fs.readFileSync(pendingRestore);
    if (bytes.subarray(0, 16).toString() !== "SQLite format 3\0")
      throw new Error("数据库备份格式无效，原数据库未修改");
    const restored = new SQL.Database(bytes);
    try {
      if (restored.exec("PRAGMA integrity_check")[0]?.values[0]?.[0] !== "ok")
        throw new Error("数据库备份完整性检查失败，原数据库未修改");
      const tables = new Set(restored.exec("SELECT name FROM sqlite_master WHERE type='table'")[0]?.values.map(([name]) => name));
      if (!["game_rooms", ...projections].every((name) => tables.has(name)))
        throw new Error("数据库备份缺少游戏数据表，原数据库未修改");
      for (const [code, version, json] of restored.exec("SELECT code, version, state FROM game_rooms")[0]?.values || []) {
        const state = decoded(json);
        if (state?.code !== code || state.version !== version || !state.teams || !state.players || !Array.isArray(state.questions) || !Array.isArray(state.events))
          throw new Error("数据库备份包含无效房间，原数据库未修改");
      }
    } finally {
      restored.close();
    }
    if (fs.existsSync(absolute))
      fs.copyFileSync(absolute, `${absolute}.before-restore-${Date.now()}`, fs.constants.COPYFILE_EXCL);
    fs.renameSync(pendingRestore, absolute);
    console.log("已从经过验证的备份恢复SQLite数据");
  }
  let db = new SQL.Database(
    fs.existsSync(absolute) ? fs.readFileSync(absolute) : undefined,
  );
  db.run(sqliteSchema);
  let durableBytes;
  const sqliteWriteKey = Symbol("sqlite writes");
  const waitForWrites = async () => {
    while (queues.has(sqliteWriteKey)) {
      const pending = queues.get(sqliteWriteKey);
      await pending.catch(() => {});
      if (queues.get(sqliteWriteKey) === pending) break;
    }
  };
  const persist = async () => {
    const tmp = absolute + ".tmp";
    const bytes = Buffer.from(db.export());
    const file = await fs.promises.open(tmp, "w", 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.promises.rename(tmp, absolute);
    durableBytes = bytes;
  };
  await persist();
  // Readers see only states whose file sync and rename have completed. Waiting
  // for the whole write queue to drain can starve login and broadcasts while
  // players keep joining; reading the mutable database can expose a write that
  // later fails. Keep the last durable JSON for each room instead.
  const committedRooms = new Map(
    db.exec("SELECT code, state FROM game_rooms")[0]?.values ?? [],
  );
  const read = (code) => {
    const stmt = db.prepare("SELECT state FROM game_rooms WHERE code=?");
    try {
      stmt.bind([code]);
      return stmt.step() ? decoded(stmt.getAsObject().state) : null;
    } finally {
      stmt.free();
    }
  };
  return {
    kind: "sqlite",
    read: async (code) => {
      const state = committedRooms.get(code);
      return state === undefined ? null : decoded(state);
    },
    codes: async () => [...committedRooms.keys()],
    mutate(code, fn) {
      // One SQLite file needs one write queue even when different rooms write.
      // Filesystem I/O yields to the event loop; acknowledgement still waits for
      // fsync and atomic rename, so a successful command remains durable.
      return queue(sqliteWriteKey, async () => {
        const before = read(code),
          state = before ? structuredClone(before) : null;
        const result = fn(state),
          next = result?.state ?? state;
        if (!next) throw new GameError("房间不存在", 404);
        next.version = (before?.version ?? 0) + 1;
        try {
          const stateJson = encoded(next);
          db.run("BEGIN IMMEDIATE");
          db.run(
            "INSERT INTO game_rooms(code,version,state) VALUES(?,?,?) ON CONFLICT(code) DO UPDATE SET version=excluded.version,state=excluded.state",
            [code, next.version, stateJson],
          );
          for (const [table, id, row] of differences(next, before)) {
            if (row === null)
              db.run(`DELETE FROM ${table} WHERE id=? AND room_code=?`, [
                id,
                code,
              ]);
            else if (table === "game_events")
              db.run(
                "INSERT OR IGNORE INTO game_events(id,room_code,data,before_state,after_state) VALUES(?,?,?,?,?)",
                [
                  id,
                  code,
                  encoded(row),
                  encoded(auditState(before)),
                  encoded(auditState(next)),
                ],
              );
            else
              db.run(
                `INSERT INTO ${table}(id,room_code,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`,
                [id, code, encoded(row)],
              );
          }
          db.run("COMMIT");
          await persist();
          committedRooms.set(code, stateJson);
        } catch (e) {
          try {
            db.run("ROLLBACK");
          } catch {
            /* COMMIT may already have completed. */
          }
          db.close();
          db = new SQL.Database(durableBytes);
          throw e;
        }
        return result?.value ?? next;
      });
    },
    close: async () => {
      await waitForWrites();
      await persist();
      db.close();
    },
  };
}
