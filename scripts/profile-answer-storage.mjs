// An isolated local PostgreSQL benchmark; never points at the live game.
import fs from "node:fs/promises";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { postgresSchemaSql } from "../server/lib/postgresMigration.js";
const storeModule = process.env.PROFILE_STORE_MODULE
  ? pathToFileURL(path.resolve(process.env.PROFILE_STORE_MODULE))
  : new URL("../server/lib/store.js", import.meta.url);
const { createStore } = await import(storeModule.href);
const { newRoom, command, publicState } = await import(new URL("./engine.js", storeModule).href);
const url = process.env.TEST_DATABASE_URL;
if (!url || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname))
  throw Error("Use an isolated local TEST_DATABASE_URL; remote databases are refused");
const output = path.resolve(process.env.PROFILE_OUTPUT || "artifacts/load-tests/answer-storage-profile.json");
const sizes = (process.env.PROFILE_PLAYERS || "200,1200").split(",").map(Number);
const batch = process.env.PROFILE_BATCH === "true";
const removed = Number(process.env.PROFILE_REMOVED_PLAYERS || 0);
const history = Number(process.env.PROFILE_HISTORY_EVENTS || 0);
if (sizes.some((n) => !Number.isInteger(n) || n < 5 || n > 1500 || n % 5))
  throw Error("PROFILE_PLAYERS must contain multiples of five from 5 to 1500");
if ([removed, history].some((n) => !Number.isInteger(n) || n < 0 || n > 10000))
  throw Error("Profile history counts must be integers from 0 to 10000");
const context = new AsyncLocalStorage();
const originalQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function (...args) {
  const sample = context.getStore(), at = performance.now();
  const record = () => {
    if (!sample) return;
    const sql = typeof args[0] === "string" ? args[0] : args[0]?.text || "";
    sample.sql.push({ type: sql.split(/\s+/).slice(0, 3).join(" "), ms: performance.now() - at });
  };
  if (typeof args.at(-1) === "function") {
    const callback = args.pop();
    return originalQuery.call(this, ...args, (...values) => { record(); callback(...values); });
  }
  return originalQuery.apply(this, args).then((value) => { record(); return value; }, (error) => { record(); throw error; });
};
const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: sorted[Math.floor((sorted.length - 1) * 0.5)], p95: sorted[Math.floor((sorted.length - 1) * 0.95)], max: sorted.at(-1) };
};
const results = [];
try {
  for (const count of sizes) {
    const schema = `profile_${randomUUID().replaceAll("-", "")}`;
    const pool = new pg.Pool({ connectionString: url });
    let store;
    try {
      await pool.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await postgresSchemaSql(schema));
      store = await createStore({ databaseUrl: url, schema });
      const code = "471901", teams = ["east", "central", "north", "west", "shanghai"];
      const state = newRoom(code, "isolated-host-hash");
      for (let i = 0; i < count; i++) {
        const id = `player-${i}`;
        state.players[id] = { id, nickname: `k6_profile_${i}`, tokenHash: "synthetic-hash", team: teams[i % 5], joinedAt: Date.now(), removed: false };
        state.events.push({ id: randomUUID(), type: "join", text: `k6_profile_${i}加入队伍`, actor: id, at: Date.now() });
      }
      for (let i = 0; i < removed; i++) {
        const id = `removed-${i}`;
        state.players[id] = { id, nickname: `past_${i}`, tokenHash: "synthetic-hash", team: teams[i % 5], joinedAt: Date.now(), removed: true };
      }
      for (let i = 0; i < history; i++) state.events.push({ id: randomUUID(), type: "historical", text: `保留的历史操作记录${i}`, actor: "system", at: Date.now() });
      command(state, { role: "host" }, "start");
      state.teams.east.position = 4;
      state.phase = "quiz_ready";
      command(state, { role: "host" }, "startQuiz", { seconds: 300 });
      await store.mutate(code, () => ({ state }));
      const initial = await store.read(code);
      const samples = [], start = performance.now();
      await Promise.all(Array.from({ length: count / 5 }, (_, i) => (async () => {
        await delay(i / (count / 5) * 1000);
        const sample = { sql: [] }, at = performance.now();
        await context.run(sample, () => store.mutate(code, (s) => {
          sample.queueAndReadMs = performance.now() - at;
          const cpu = performance.now();
          command(s, { role: "player", playerId: `player-${i * 5}` }, "answer", { option: i % 2 ? "A" : "B", ballotId: s.quiz.ballotId });
          sample.engineMs = performance.now() - cpu;
        }, { batch }));
        sample.totalMs = performance.now() - at;
        samples.push(sample);
      })()));
      const final = await store.read(code);
      if (Object.keys(final.quiz.answers).length !== count / 5) throw Error("Lost answer in profiling fixture");
      const shared = publicState(initial, { role: "screen" }, new Set(Object.keys(initial.players)));
      const fields = Object.fromEntries(Object.entries(shared).map(([key, value]) => [key, Buffer.byteLength(JSON.stringify(value) || "null")]));
      const queries = {};
      for (const sample of samples)
        for (const query of sample.sql) (queries[query.type] ||= []).push(query.ms);
      const item = {
        players: count, removedPlayers: removed, priorEvents: history, votes: samples.length, batch, elapsedMs: performance.now() - start,
        scope: "Local PostgreSQL persistence only; excludes network and socket fanout",
        total: stats(samples.map((x) => x.totalMs)), queueAndRead: stats(samples.map((x) => x.queueAndReadMs)),
        engine: stats(samples.map((x) => x.engineMs)),
        sqlQueries: samples.reduce((sum, x) => sum + x.sql.length, 0),
        transactions: queries.BEGIN?.length || 0,
        sqlPerAnswer: samples.reduce((sum, x) => sum + x.sql.length, 0) / samples.length,
        queries: Object.fromEntries(Object.entries(queries).map(([type, values]) => [type, { count: values.length, ...stats(values) }])),
        snapshotBytes: Buffer.byteLength(JSON.stringify(shared)), snapshotFields: fields,
      };
      results.push(item);
      console.log(JSON.stringify(item));
    } finally {
      await store?.close();
      await pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await pool.end();
    }
  }
  await fs.mkdir(path.dirname(output), { recursive: true });
  await fs.writeFile(output, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
} finally {
  pg.Client.prototype.query = originalQuery;
}
