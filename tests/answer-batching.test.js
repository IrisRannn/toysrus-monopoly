import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { createApp } from "../server/index.js";
import { createStore } from "../server/lib/store.js";
import { authorize } from "../server/lib/auth.js";
import { newRoom, command, prepareAnswer, publicState } from "../server/lib/engine.js";
import { postgresSchemaSql } from "../server/lib/postgresMigration.js";
const url = process.env.TEST_DATABASE_URL;
const code = "471902", host = { role: "host" };
async function fixture(fn) {
  const schema = `answer_test_${randomUUID().replaceAll("-", "")}`;
  const pool = new pg.Pool({ connectionString: url });
  let store;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await postgresSchemaSql(schema));
    store = await createStore({ databaseUrl: url, schema });
    const s = newRoom(code, "test-host");
    for (let i = 0; i < 20; i++) s.players[`p${i}`] = { id: `p${i}`, nickname: `员工${i}`, team: "east" };
    command(s, host, "start");
    s.teams.east.position = 4;
    s.phase = "quiz_ready";
    command(s, host, "startQuiz", { questionId: s.questions.find((q) => q.answer === "A" && [0, 4].includes(q.tile)).id, seconds: 300 });
    await store.mutate(code, () => ({ state: s }));
    await fn({ schema, pool, store, initial: await store.read(code) });
  } finally {
    await store?.close();
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
}
const vote = (id, option = "A", ballotId) => {
  const receivedAt = Date.now();
  return (s) => prepareAnswer(s, { role: "player", playerId: id }, { option, ballotId }, receivedAt);
};

test("concurrent HTTP joins return distinct committed credentials and reject invalid entries", { skip: !url }, async () => {
  await fixture(async ({ pool, schema, store, initial }) => {
    const app = await createApp({ store });
    try {
      await new Promise((resolve, reject) => {
        app.server.once("error", reject);
        app.server.listen(0, "127.0.0.1", resolve);
      });
      const endpoint = `http://127.0.0.1:${app.server.address().port}/api/rooms/${code}/players`;
      const results = await Promise.all(Array.from({ length: 80 }, async (_, index) => {
        const nickname = `入场测试${index}`;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ team: index === 17 ? "invalid" : "east", nickname }),
        });
        assert.equal(response.status, index === 17 ? 400 : 201);
        return { nickname, credentials: await response.json(), ok: response.ok };
      }));
      const raw = async () => (await pool.query(
        `SELECT version,state FROM ${schema}.game_rooms WHERE code=$1`, [code],
      )).rows[0];
      const beforeFold = await raw();
      assert.deepEqual(beforeFold.state, initial, "Joining must leave the room JSON untouched");
      assert.equal(Number(beforeFold.version), initial.version + 79);
      const audits = (await pool.query(
        `SELECT data,before_state,after_state FROM ${schema}.game_events WHERE room_code=$1 AND event_type='join'`, [code],
      )).rows;
      assert.equal(audits.length, 79);
      assert(audits.every((audit) => audit.before_state.quiz.id === initial.quiz.id &&
        audit.before_state.quiz.submitted === 0 &&
        JSON.stringify(audit.before_state) === JSON.stringify(audit.after_state)));
      const reopened = await createStore({ databaseUrl: url, schema });
      let stored;
      try {
        stored = await reopened.read(code);
      } finally {
        await reopened.close();
      }
      assert.equal(Object.keys(stored.players).length, Object.keys(initial.players).length + 79);
      assert.equal(stored.version, initial.version + 79);
      assert.equal(stored.events.filter((entry) => entry.type === "join").length, 79);
      const accepted = results.filter((entry) => entry.ok);
      assert.equal(new Set(accepted.map((entry) => entry.credentials.token)).size, 79);
      for (const { nickname, credentials } of accepted) {
        assert.equal(authorize(stored, "player", credentials.token).playerId, credentials.playerId);
        assert.equal(stored.players[credentials.playerId].nickname, nickname);
      }
      const lateId = randomUUID();
      const pending = store.join(code, { id: lateId, tokenHash: "test-hash" }, { team: "east", nickname: "并发入场" });
      const hostAction = store.mutate(code, (state) => {
        assert.equal(state.players[lateId].nickname, "并发入场");
        command(state, host, "closeQuiz");
        command(state, host, "removePlayer", { playerId: lateId });
      });
      await Promise.all([pending, hostAction]);
      const folded = await raw();
      assert.equal(folded.state.players[lateId].removed, true);
      assert.equal(folded.state.events.filter((entry) => entry.type === "join").length, 80);
      assert.deepEqual(folded.state, await store.read(code));
      assert.equal((await pool.query(`SELECT count(*)::int AS total FROM ${schema}.game_pending_joins`)).rows[0].total, 0);

      const newCode = "471903";
      const firstPlayer = { id: randomUUID(), tokenHash: "test-hash" };
      const createRoom = () => newRoom(newCode, "test-host");
      await assert.rejects(store.join(newCode, firstPlayer, { team: "invalid", nickname: "首位玩家" }, createRoom), /队伍无效/);
      assert.equal(await store.read(newCode), null);
      await store.join(newCode, firstPlayer, { team: "east", nickname: "首位玩家" }, createRoom);
      const created = await store.read(newCode);
      assert.equal(created.version, 1);
      assert.equal(created.players[firstPlayer.id].nickname, "首位玩家");
      assert.equal(created.events.at(-1).actor, firstPlayer.id);
    } finally {
      await app.close();
    }
  });
});

test("PostgreSQL batches votes durably, preserves individual audits and rejects a stale ballot", { skip: !url }, async () => {
  await fixture(async ({ schema, pool, store, initial }) => {
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      if (i === 3) jobs.push(store.submitAnswer(code, vote("p0", "C", "old-ballot")));
      jobs.push(store.submitAnswer(code, vote(`p${i}`, i % 2 ? "B" : "A")));
    }
    jobs.push(store.submitAnswer(code, vote("p0", "D")));
    const results = await Promise.allSettled(jobs);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 21);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    // A separate connection must see all data by the time acknowledgements resolve.
    const stored = (await pool.query(`SELECT version,state FROM ${schema}.game_rooms WHERE code=$1`, [code])).rows[0];
    assert.equal(Number(stored.version), initial.version + 21);
    assert.equal(Object.keys(stored.state.quiz.answers).length, 20);
    assert.equal(stored.state.quiz.answers.p0.option, "D");
    assert.equal(stored.state.players.p0.nickname, "员工0");
    assert(results.filter((r) => r.status === "fulfilled").every((r) => r.value.version === stored.state.version));
    const answers = (await pool.query(`SELECT player_id,option FROM ${schema}.answers WHERE room_code=$1`, [code])).rows;
    assert.equal(answers.length, 20);
    assert.equal(answers.find((a) => a.player_id === "p0").option, "D");
    const audits = (await pool.query(`SELECT before_state,after_state FROM ${schema}.game_events WHERE event_type='answer'`)).rows;
    assert.equal(audits.length, 21);
    const submitted = audits.map((a) => a.after_state.quiz.submitted).sort((a, b) => a - b);
    assert.deepEqual(submitted, [...Array.from({ length: 20 }, (_, i) => i + 1), 20]);
    for (const audit of audits) assert([0, 1].includes(audit.after_state.quiz.submitted - audit.before_state.quiz.submitted));
  });
});

test("PostgreSQL rolls back every batched vote on a storage error and accepts subsequent votes", { skip: !url }, async () => {
  await fixture(async ({ schema, pool, store, initial }) => {
    await pool.query(`ALTER TABLE ${schema}.answers ADD CONSTRAINT fail_test_option CHECK(option!='D')`);
    const results = await Promise.allSettled([
      store.submitAnswer(code, vote("p0", "A")),
      store.submitAnswer(code, vote("p1", "D")),
    ]);
    assert(results.every((r) => r.status === "rejected" && r.reason.code === "23514"));
    assert.deepEqual(await store.read(code), initial);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM ${schema}.answers`)).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM ${schema}.game_events WHERE event_type='answer'`)).rows[0].n, 0);
    await pool.query(`ALTER TABLE ${schema}.answers DROP CONSTRAINT fail_test_option`);
    await store.submitAnswer(code, vote("p0"));
    assert.equal((await store.read(code)).quiz.answers.p0.option, "A");
  });
});

test("a burst spanning multiple transactions keeps every vote ahead of a subsequent host close", { skip: !url }, async () => {
  await fixture(async ({ schema, pool, store, initial }) => {
    const votes = Array.from({ length: 240 }, (_, i) => store.submitAnswer(code, vote(`p${i % 20}`)));
    const close = store.mutate(code, (s) => command(s, host, "closeQuiz"));
    await Promise.all([...votes, close]);
    const state = await store.read(code);
    assert.equal(state.version, initial.version + 241);
    assert.equal(state.phase, "quiz_closed");
    assert.equal(Object.keys(state.quiz.answers).length, 20);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM ${schema}.game_events WHERE event_type='answer'`)).rows[0].n, 240);
  });
});

test("votes keep coalescing while waiting for the database room lock", { skip: !url }, async () => {
  await fixture(async ({ schema, pool, store }) => {
    const blocker = await pool.connect();
    const jobs = [];
    const timings = [];
    const submit = (index) => {
      const timing = { received: performance.now() };
      timings.push(timing);
      jobs.push(store.submitAnswer(code, vote(`p${index}`), timing));
    };
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${schema}:${code}`]);
      submit(0);
      await delay(45);
      submit(1);
      await delay(45);
      submit(2);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await Promise.all(jobs);
    assert.deepEqual(timings.map(({ batchSize }) => batchSize), [3, 3, 3]);
    for (const { queueMs, poolMs, readMs } of timings)
      assert([queueMs, poolMs, readMs].every((ms) => ms >= 0));
  });
});

test("host close and shutdown flush earlier votes; no delayed vote can reopen a closed ballot", { skip: !url }, async () => {
  await fixture(async ({ schema, store, initial }) => {
    const first = store.submitAnswer(code, vote("p0"));
    const second = store.submitAnswer(code, vote("p1"));
    const closed = store.mutate(code, (s) => command(s, host, "closeQuiz"));
    await Promise.all([first, second, closed]);
    const state = await store.read(code);
    assert.equal(state.phase, "quiz_closed");
    assert.equal(Object.keys(state.quiz.answers).length, 2);
    await assert.rejects(store.submitAnswer(code, vote("p2")), /截止/);
    assert.equal((await store.read(code)).version, initial.version + 3);
    await store.mutate(code, (s) => { s.phase = "answering"; });
    const finalVote = store.submitAnswer(code, vote("p3"));
    await store.close();
    await finalVote;
    const reopened = await createStore({ databaseUrl: url, schema });
    try { assert.equal((await reopened.read(code)).quiz.answers.p3.option, "A"); }
    finally { await reopened.close(); }
  });
});

test("compact public history preserves visible recent events, privacy and the host's full log", () => {
  const s = newRoom(code, "host");
  for (let i = 0; i < 150; i++) s.events.push({ id: `e${i}`, type: "test", text: `事件${i}`, private: i % 2 === 0 });
  const original = structuredClone(s.events);
  const shared = publicState(s, { role: "screen" });
  assert.deepEqual(shared.events.map((e) => e.id), ["e145", "e147", "e149"]);
  assert.equal(publicState(s, host).events.length, 100);
  assert.deepEqual(s.events, original);
  assert(!shared.events.some((e) => e.private));
});
