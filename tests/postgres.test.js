import { test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { createStore } from "../server/lib/store.js";
import { newRoom, command, tick, publicState } from "../server/lib/engine.js";
import { postgresSchemaSql } from "../server/lib/postgresMigration.js";
const url = process.env.TEST_DATABASE_URL;
// Uses only a unique isolated schema. Never reset or modify existing game data.
test(
  "PostgreSQL row locks serialize two independent connections; 10 votes, restart, audit and question bank privacy",
  { skip: !url },
  async () => {
    const schema = `monopoly_test_${randomUUID().replaceAll("-", "")}`;
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await postgresSchemaSql(schema));
    const first = await createStore({ databaseUrl: url, schema }),
      second = await createStore({ databaseUrl: url, schema });
    const code = String(randomInt(100000, 1000000)),
      host = { role: "host" },
      now = Date.now();
    let firstClosed = false;
    try {
      await first.mutate(code, () => ({ state: newRoom(code, "hosthash") }));
      await first.mutate(code, (s) => {
        s.players.rep = { id: "rep", nickname: "代表", team: "east" };
        command(s, host, "start", {}, now);
        command(
          s,
          { role: "player", playerId: "rep" },
          "claimRepresentative",
          {},
          now,
        );
      });
      const attempts = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          (i % 2 ? first : second).mutate(code, (s) =>
            command(
              s,
              { role: "player", playerId: "rep" },
              "roll",
              {},
              now,
              () => 4,
            ),
          ),
        ),
      );
      assert.equal(attempts.filter((x) => x.status === "fulfilled").length, 1);
      await first.mutate(code, (s) => {
        tick(s, s.transitionAt);
        tick(s, s.transitionAt);
        tick(s, s.transitionAt);
        command(
          s,
          host,
          "saveQuestion",
          {
            id: "pg-test-question",
            tile: 4,
            text: "数据库并发测试题",
            options: { A: "甲", B: "乙", C: "丙", D: "丁" },
            answer: "A",
          },
          now,
        );
        command(s, host, "startQuiz", { questionId: "pg-test-question" }, now);
        for (let i = 0; i < 10; i++)
          s.players["v" + i] = {
            id: "v" + i,
            nickname: "员工" + i,
            team: "east",
          };
      });
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 ? first : second).mutate(code, (s) =>
            command(
              s,
              { role: "player", playerId: "v" + i },
              "answer",
              { option: i < 4 ? "A" : i < 7 ? "B" : i < 9 ? "C" : "D" },
              now + 1,
            ),
            { batch: true },
          ),
        ),
      );
      const state = await second.read(code);
      assert.equal(Object.keys(state.quiz.answers).length, 10);
      assert.deepEqual(publicState(state, host).quiz.counts, {
        A: 4,
        B: 3,
        C: 2,
        D: 1,
      });
      const saved = (
        await pool.query(
          `SELECT count(*)::int n FROM ${schema}.answers WHERE room_code=$1`,
          [code],
        )
      ).rows[0].n;
      assert.equal(saved, 10);
      const position = (
        await pool.query(
          `SELECT position FROM ${schema}.teams WHERE room_code=$1 AND team_key='east'`,
          [code],
        )
      ).rows[0].position;
      assert.equal(position, 4);
      const audit = (
        await pool.query(
          `SELECT before_state,after_state FROM ${schema}.game_events WHERE room_code=$1 LIMIT 1`,
          [code],
        )
      ).rows[0];
      assert(audit.before_state);
      assert(audit.after_state);
      const protection = (await pool.query(`SELECT relrowsecurity,
        NOT EXISTS(SELECT FROM aclexplode(coalesce(c.relacl, acldefault('r',c.relowner)))
          WHERE grantee=0 AND privilege_type='SELECT') AS private
        FROM pg_class c WHERE oid=$1::regclass`, [`${schema}.questions`])).rows[0];
      assert.deepEqual(protection, { relrowsecurity: true, private: true });
      await first.close();
      firstClosed = true;
      const restored = await createStore({ databaseUrl: url, schema });
      assert.equal(
        Object.keys((await restored.read(code)).quiz.answers).length,
        10,
      );
      await restored.mutate(code, (s) => command(s, host, "reset", { confirm: code }));
      const reset = await restored.read(code);
      assert.equal(Object.keys(reset.players).length, 0);
      assert.equal(reset.quiz, null);
      assert.deepEqual(reset.events.map(({ type }) => type), ["reset"]);
      for (const [table, expected] of [["players", 0], ["answers", 0], ["game_events", 1], ["game_turns", 1]]) {
        const { rows } = await pool.query(`SELECT count(*)::int AS count FROM ${schema}.${table} WHERE room_code=$1`, [code]);
        assert.equal(rows[0].count, expected);
      }
      await restored.close();
    } finally {
      if (!firstClosed) await first.close();
      await second.close();
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  },
);
