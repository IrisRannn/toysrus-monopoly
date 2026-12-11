import fs from "node:fs";
import path from "node:path";
import initSqlJs from "sql.js";
import pg from "pg";
import { applyVote, GameError, joinPlayer } from "./engine.js";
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
const gameResetTables = ["players", "answers", "game_events", "game_turns"];
const wasReset = (next, previous) => next.gameResetId !== previous?.gameResetId;
export const sqliteSchema = `
CREATE TABLE IF NOT EXISTS game_rooms (code TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS teams (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS answers (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS game_events (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL, before_state TEXT, after_state TEXT);
CREATE TABLE IF NOT EXISTS game_turns (id TEXT PRIMARY KEY, room_code TEXT NOT NULL, data TEXT NOT NULL);
`;
function answerRow(s, playerId, answer) {
  return {
    ...answer,
    playerId,
    questionId: s.quiz.question.id,
    quizId: s.quiz.id,
    team: s.currentTeam,
  };
}
function rows(s) {
  return {
    teams: Object.values(s.teams).map((x) => [`${s.code}:${x.id}`, x]),
    players: Object.values(s.players).map((x) => [x.id, x]),
    questions: s.questions.map((x) => [x.id, x]),
    answers: s.quiz
      ? Object.entries(s.quiz.answers).map(([id, a]) => [
          `${s.quiz.id}:${id}`,
          answerRow(s, id, a),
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
const MAX_ROOM_PLAYERS = 5000;
const JOIN_BATCH_SIZE = 128;
const ANSWER_BATCH_SIZE = 128;

function initializeJoinRoom(state, createRoom) {
  if (state) return state;
  if (!createRoom) throw new GameError("房间不存在", 404);
  return createRoom();
}

async function writePostgresRoom(client, schema, state) {
  await client.query(
    `WITH folded AS (DELETE FROM ${schema}.game_pending_joins WHERE room_code=$1)
     INSERT INTO ${schema}.game_rooms(code,version,state) VALUES($1,$2,$3)
     ON CONFLICT(code) DO UPDATE SET version=EXCLUDED.version,state=EXCLUDED.state`,
    [state.code, state.version, encoded(state)],
  );
}

async function loadPostgresRoom(client, schema, code) {
  // Load both parts in one MVCC snapshot, including during compaction.
  const { rows: [room] } = await client.query(
    `SELECT r.state, r.version, (
       SELECT jsonb_agg(jsonb_build_array(p.data, e.data) ORDER BY j.version)
       FROM ${schema}.game_pending_joins j
       JOIN ${schema}.players p ON p.id=j.player_id
       JOIN ${schema}.game_events e ON e.id=j.event_id
       WHERE j.room_code=r.code
     ) AS joins FROM ${schema}.game_rooms r WHERE r.code=$1`,
    [code],
  );
  if (!room) return null;
  const state = decoded(room.state);
  if (room.joins) {
    for (const [player, event] of room.joins) {
      state.players[player.id] = player;
      state.events.push(event);
    }
    state.version = Number(room.version);
    state.undo = null;
  }
  return state;
}
function differences(s, before) {
  const afterRows = rows(s),
    beforeRows = before ? rows(before) : {},
    out = [];
  for (const table of projections) {
    const old = new Map(
      (wasReset(s, before) && gameResetTables.includes(table) ? [] : beforeRows[table] || [])
        .map(([id, row]) => [id, encoded(row)]),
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
  if (wasReset(next, previous))
    for (const table of gameResetTables)
      await client.query(`DELETE FROM ${schema}.${table} WHERE room_code=$1`, [next.code]);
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
function applyPostgresVotes(state, jobs, votes, audits) {
  // This snapshot is private to the transaction. Validation never mutates it,
  // so one rejected vote cannot change state seen by the next request.
  let before = auditState(state);
  return jobs.map(({ prepare }) => {
    let vote;
    try {
      vote = prepare(state);
    } catch (error) {
      return { ok: false, error };
    }
    const { playerId, answer, event } = vote;
    const submitted = before.quiz.submitted + Number(!Object.hasOwn(state.quiz.answers, playerId));
    const after = { ...before, quiz: { ...before.quiz, submitted } };
    applyVote(state, vote);
    state.version++;
    votes.set(playerId, {
      id: `${state.code}:${state.quiz.id}:${playerId}`,
      data: answerRow(state, playerId, answer),
    });
    audits.push({
      id: `${state.code}:${event.id}`,
      data: event,
      before_state: before,
      after_state: after,
    });
    before = after;
    return { ok: true };
  });
}

async function writePostgresVotes(client, schema, state, votes, audits) {
  // Only touched ballots and new audit records are projected. Each batch
  // persists the room once, with no history scan or per-vote state copies.
  await client.query(
    `WITH folded AS (
       DELETE FROM ${schema}.game_pending_joins WHERE room_code=$1
     ), saved_votes AS (
       INSERT INTO ${schema}.answers(id,room_code,data)
       SELECT id,$1,data FROM jsonb_to_recordset($4::jsonb) AS v(id text,data jsonb)
       ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data
     ), saved_events AS (
       INSERT INTO ${schema}.game_events(id,room_code,data,before_state,after_state)
       SELECT id,$1,data,before_state,after_state
       FROM jsonb_to_recordset($5::jsonb) AS e(id text,data jsonb,before_state jsonb,after_state jsonb)
     )
     UPDATE ${schema}.game_rooms SET version=$2,state=$3 WHERE code=$1`,
    [state.code, state.version, encoded(state), encoded([...votes.values()]), encoded(audits)],
  );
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
      await pool.query(`BEGIN;
        SELECT pg_advisory_xact_lock(hashtext('${schema}:game_pending_joins'));
        CREATE TABLE IF NOT EXISTS ${schema}.game_pending_joins (
          room_code text NOT NULL REFERENCES ${schema}.game_rooms(code) ON DELETE CASCADE,
          version bigint NOT NULL,
          player_id text NOT NULL,
          event_id text NOT NULL,
          PRIMARY KEY(room_code, version)
        );
        ALTER TABLE ${schema}.game_pending_joins ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON ${schema}.game_pending_joins FROM PUBLIC;
        COMMIT;`);
    } catch (error) {
      await pool.end();
      throw error;
    }
    const pending = new Map();
    const pendingJoins = new Map();
    let closing = false, closePromise;
    const transaction = async (code, group) => {
      const { jobs, answers } = group;
      const measured = !!answers || jobs.some((job) => job.timing);
      const started = measured ? performance.now() : 0;
      const client = await pool.connect();
      const connected = measured ? performance.now() : 0;
      try {
        await client.query("BEGIN");
        // Serialize joins, votes and ordinary commands across connections.
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${schema}:${code}`]);
        const previous = await loadPostgresRoom(client, schema, code);
        if (pending.get(code) === group) pending.delete(code);
        const loaded = measured ? performance.now() : 0;
        let current = previous, changed = false;
        const outcomes = [], audits = new Map();
        const votes = new Map(), answerAudits = [];
        if (answers) {
          outcomes.push(...applyPostgresVotes(current, jobs, votes, answerAudits));
        } else for (const job of jobs) {
          // A rejected command cannot leave partial edits in the next request's state.
          const candidate = current ? structuredClone(current) : null;
          try {
            const result = job.fn(candidate);
            const next = result?.state ?? candidate;
            if (next) {
              next.version = (current?.version ?? 0) + 1;
              const existing = new Set((current?.events || []).map((e) => e.id));
              const before = wasReset(next, current) ? null : auditState(current), after = auditState(next);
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
        if (votes.size) {
          await writePostgresVotes(client, schema, current, votes, answerAudits);
        } else if (changed) {
          await writePostgresRoom(client, schema, current);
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
              queueMs: Math.max(0, started - timing.received),
              poolMs: Math.max(0, connected - Math.max(started, timing.received)),
              readMs: loaded - Math.max(connected, timing.received),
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
    const joinTransaction = async (code, group) => {
      const client = await pool.connect();
      // Keep accepting joins while the queue, pool or room lock is busy.
      const takeJobs = () => {
        if (pendingJoins.get(code) === group) pendingJoins.delete(code);
        return group.jobs;
      };
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${schema}:${code}`]);
        const jobs = takeJobs();
        const { rows: [room] } = await client.query(
          `SELECT r.version, (SELECT count(*)::int FROM ${schema}.players
             WHERE room_code=r.code) AS players,
             jsonb_build_object('status', s.status, 'phase', s.phase, 'teams', s.teams,
               'turnId', s."turnId", 'currentTeam', s."currentTeam", 'dice', s.dice,
               'quiz', CASE WHEN s.quiz IS NOT NULL THEN jsonb_build_object(
                 'id', s.quiz->'id', 'submitted', (SELECT count(*) FROM jsonb_object_keys(s.quiz->'answers')),
                 'result', s.quiz->'result') END) AS audit
           FROM ${schema}.game_rooms r CROSS JOIN LATERAL jsonb_to_record(r.state) AS
             s(status text, phase text, teams jsonb, "turnId" integer, "currentTeam" text, dice jsonb, quiz jsonb)
           WHERE r.code=$1`, [code],
        );
        const initial = room ? null : initializeJoinRoom(null, jobs[0].createRoom);
        const audit = room?.audit ?? auditState(initial);
        let version = Number(room?.version ?? 0);
        const count = room?.players ?? 0;
        const joins = [];
        const outcomes = jobs.map(({ player, input }) => {
          try {
            if (count + joins.length >= MAX_ROOM_PLAYERS)
              throw new GameError("房间人数已达上限");
            const event = joinPlayer(player, input, audit.teams);
            joins.push({ player, event, version: ++version });
            return { ok: true };
          } catch (error) {
            return { ok: false, error };
          }
        });
        if (joins.length) {
          if (initial) {
            // The public room can be created by its first successful join.
            initial.version = 1;
            await writePostgresRoom(client, schema, initial);
            await writePostgresProjections(client, schema, initial, null, new Map());
          }
          await client.query(
            `WITH joins AS (
               SELECT * FROM jsonb_to_recordset($2::jsonb) AS j(player jsonb, event jsonb, version bigint)
             ), saved_players AS (
               INSERT INTO ${schema}.players(id,room_code,data)
               SELECT $1||':'||(player->>'id'), $1, player FROM joins
             ), saved_events AS (
               INSERT INTO ${schema}.game_events(id,room_code,data,before_state,after_state)
               SELECT $1||':'||(event->>'id'), $1, event, $3::jsonb, $3::jsonb FROM joins
             ), markers AS (
               INSERT INTO ${schema}.game_pending_joins(room_code,version,player_id,event_id)
               SELECT $1, version, $1||':'||(player->>'id'), $1||':'||(event->>'id') FROM joins
             )
             UPDATE ${schema}.game_rooms SET version=$4 WHERE code=$1`,
            [code, encoded(joins), encoded(audit), version],
          );
        }
        await client.query("COMMIT");
        return outcomes;
      } catch (error) {
        takeJobs();
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    const flushJoins = (code, seal = false) => {
      const group = pendingJoins.get(code);
      if (!group) return;
      if (seal) pendingJoins.delete(code);
      if (group.queued) return;
      group.queued = true;
      clearTimeout(group.timer);
      void queue(code, () => joinTransaction(code, group)).then(
        (outcomes) => outcomes.forEach((outcome, i) => !outcome.ok
          ? group.jobs[i].reject(outcome.error)
          : group.jobs[i].resolve()),
        (error) => {
          if (pendingJoins.get(code) === group) pendingJoins.delete(code);
          group.jobs.forEach((job) => job.reject(error));
        },
      );
    };
    const flush = (code, seal = true) => {
      const batch = pending.get(code);
      if (!batch) return;
      if (seal) pending.delete(code);
      if (batch.queued) return;
      batch.queued = true;
      clearTimeout(batch.timer);
      void queue(code, () => transaction(code, batch)).then(
        (outcomes) => outcomes.forEach((outcome, i) => !outcome.ok
          ? batch.jobs[i].reject(outcome.error)
          : batch.jobs[i].resolve(outcome.value ?? outcome.state)),
        (error) => {
          if (pending.get(code) === batch) pending.delete(code);
          batch.jobs.forEach((job) => job.reject(error));
        },
      );
    };
    const enqueueBatch = (code, job, answers) => new Promise((resolve, reject) => {
      let group = pending.get(code);
      if (group && group.answers !== answers) {
        flush(code);
        group = null;
      }
      if (!group) {
        group = { jobs: [], answers, timer: setTimeout(() => flush(code, !answers), 20) };
        pending.set(code, group);
      }
      group.jobs.push({ ...job, resolve, reject });
      if (group.jobs.length >= (answers ? ANSWER_BATCH_SIZE : 64)) flush(code);
    });
    return {
      kind: "postgresql",
      read: (code) => loadPostgresRoom(pool, schema, code),
      async codes() {
        return (
          await pool.query(`SELECT code FROM ${schema}.game_rooms`)
        ).rows.map((x) => x.code);
      },
      mutate(code, fn, { batch = false, timing } = {}) {
        if (closing) return Promise.reject(new Error("数据库正在关闭"));
        flushJoins(code, true);
        if (!batch) {
          // Host actions and the deadline timer are barriers: all earlier batched requests
          // enter the durable queue before close/reveal/pause/reset can run.
          flush(code);
          return queue(code, () => transaction(code, { jobs: [{ fn }] })).then(([outcome]) => {
            if (!outcome.ok) throw outcome.error;
            return outcome.value ?? outcome.state;
          });
        }
        return enqueueBatch(code, { fn, timing }, false);
      },
      submitAnswer(code, prepare, timing) {
        if (closing) return Promise.reject(new Error("数据库正在关闭"));
        flushJoins(code, true);
        return enqueueBatch(code, { prepare, timing }, true);
      },
      join(code, player, input, createRoom) {
        if (closing) return Promise.reject(new Error("数据库正在关闭"));
        flush(code);
        return new Promise((resolve, reject) => {
          let group = pendingJoins.get(code);
          if (!group) {
            group = { jobs: [], timer: setTimeout(() => flushJoins(code), 20) };
            pendingJoins.set(code, group);
          }
          group.jobs.push({ player: { ...player, removed: false }, input, createRoom, resolve, reject });
          if (group.jobs.length >= JOIN_BATCH_SIZE) flushJoins(code, true);
        });
      },
      close() {
        if (!closePromise) {
          closing = true;
          for (const code of pending.keys()) flush(code);
          for (const code of pendingJoins.keys()) flushJoins(code, true);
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
  const store = {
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
          if (wasReset(next, before))
            for (const table of gameResetTables)
              db.run(`DELETE FROM ${table} WHERE room_code=?`, [code]);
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
                  encoded(wasReset(next, before) ? null : auditState(before)),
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
    join(code, credentials, input, createRoom) {
      return store.mutate(code, (previous) => {
        const state = initializeJoinRoom(previous, createRoom);
        if (Object.keys(state.players).length >= MAX_ROOM_PLAYERS)
          throw new GameError("房间人数已达上限");
        const player = { ...credentials, removed: false };
        state.events.push(joinPlayer(player, input, state.teams));
        state.players[player.id] = player;
        state.undo = null;
        return { state };
      });
    },
    close: async () => {
      await waitForWrites();
      await persist();
      db.close();
    },
  };
  return store;
}
