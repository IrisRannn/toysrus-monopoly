import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { newRoom, command, tick } from "../server/lib/engine.js";
import { createApp } from "../server/index.js";
import { createStore } from "../server/lib/store.js";
import { TEAM_ORDER } from "../shared/gameRules.js";

const host = { role: "host" }, now = 1000;
function ready(team = "east") {
  const state = newRoom("261218", "hosthash");
  state.status = "running";
  state.currentTeam = team;
  return state;
}
const payload = (s, value) => ({ team: s.currentTeam, turnId: s.turnId, value });

test("hosts can roll for all five teams with no online player or representative, using the existing dice generator", () => {
  for (const id of TEAM_ORDER) {
    const s = ready(id);
    let rolls = 0;
    command(s, host, "hostRoll", payload(s), now, () => { rolls++; return 1; });
    assert.equal(rolls, 1);
    assert.equal(s.dice.byHost, true);
    assert.equal(s.dice.source, "online");
    assert.equal(s.dice.value, 1);
    assert.throws(() => command(s, host, "hostRoll", payload(s), now), /已投骰/);
    assert.throws(() => command(s, host, "hostDice", payload(s, 6), now), /已投骰/);
    for (let i = 0; i < 10 && s.phase !== "turn_complete"; i++) tick(s, s.transitionAt);
    assert.equal(s.teams[id].position, 1);
    assert.equal(s.events.filter(e => e.type === "dice").length, 1);
    assert.match(s.events.find(e => e.type === "dice").text, /主持人代投/);
  }
});

test("host-entered values are literal for every team, validate 1–6, and support cancel and undo", () => {
  for (const id of TEAM_ORDER) for (let value = 1; value <= 6; value++) {
    const s = ready(id);
    command(s, host, "hostDice", payload(s, value), now, () => { throw Error("Manual values must not be randomized"); });
    assert.equal(s.dice.value, value);
    assert.equal(s.dice.byHost, true);
    tick(s, s.transitionAt);
    assert.equal(s.teams[id].position, value);
    command(s, host, "undo", {}, now + 1001);
    assert.equal(s.teams[id].position, 0);
    assert.equal(s.phase, "awaiting_dice");
    command(s, host, "hostDice", payload(s, value), now + 1002);
    command(s, host, "cancelDice", {}, now + 1003);
    assert.equal(s.dice, null);
    assert.equal(s.phase, "awaiting_dice");
  }
  for (const value of [0, 7, 1.5, null, "wrong"]) {
    const s = ready();
    assert.throws(() => command(s, host, "hostDice", payload(s, value), now), /1–6/);
    assert.equal(s.dice, null);
  }
});

test("host controls reject employees, other teams, stale turns, active quizzes, pauses and completed games", () => {
  const s = ready();
  s.players.rep = { id: "rep", team: "east", removed: false };
  for (const type of ["hostRoll", "hostDice"]) {
    assert.throws(() => command(s, { role: "player", playerId: "rep" }, type, payload(s, 3), now), /主持人/);
    assert.throws(() => command(s, host, type, { ...payload(s, 3), team: "north" }, now), /回合已变化/);
    assert.throws(() => command(s, host, type, { ...payload(s, 3), turnId: s.turnId - 1 }, now), /回合已变化/);
    for (const status of ["waiting", "paused", "champion", "finished"]) {
      s.status = status;
      assert.throws(() => command(s, host, type, payload(s, 3), now), /未进行/);
    }
    s.status = "running";
    for (const phase of ["rolling", "moving", "answering", "quiz_ready", "quiz_closed", "revealed", "turn_complete"]) {
      s.phase = phase;
      assert.throws(() => command(s, host, type, payload(s, 3), now), /已投骰/);
    }
    s.phase = "awaiting_dice";
  }
  assert.equal(s.dice, null);
});

test("team order is a five-team permutation, applies before the opening, survives reset and cannot reorder an active game", () => {
  const s = newRoom("261218", "hosthash");
  const order = ["north", "west", "east", "shanghai", "central"];
  for (const invalid of [[], ["east", "east", "north", "west", "shanghai"], [...order.slice(0, 4), "unknown"]])
    assert.throws(() => command(s, host, "setOrder", { order: invalid }, now), /各一次/);
  command(s, host, "setOrder", { order }, now);
  assert.equal(s.currentTeam, "north");
  command(s, host, "start", {}, now);
  assert.throws(() => command(s, host, "setOrder", { order: TEAM_ORDER }, now), /开始前/);
  command(s, host, "reset", { confirm: s.code }, now);
  assert.deepEqual(s.order, order);
  assert.equal(s.currentTeam, "north");
  assert.equal(s.status, "waiting");
});

test("simultaneous host fallback and employee roll commit only one die; order and fallback survive database restart", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "monopoly-host-control-"));
  const file = path.join(directory, "game.sqlite");
  let store = await createStore({ databaseUrl: null, file });
  const app = await createApp({ store, assetDirectory: path.join(directory, "assets") });
  let appClosed = false;
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function post(route, body, credential, role = "host") {
    const r = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", "x-game-role": role, ...(credential ? { Authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  }
  try {
    const session = (await post("/api/rooms", {})).body;
    const route = `/api/rooms/${session.code}`;
    const employee = (await post(route + "/players", { team: "east", nickname: "离线代表" })).body;
    const order = ["east", "north", "central", "west", "shanghai"];
    const cmd = (type, data = {}) => post(route + "/commands", { type, payload: data }, session.token);
    assert.equal((await cmd("setOrder", { order })).status, 200);
    assert.equal((await cmd("start")).status, 200);
    assert.equal((await cmd("assignRepresentative", { playerId: employee.playerId })).status, 200);
    const before = await store.read(session.code);
    const outcomes = await Promise.all([
      cmd("hostRoll", payload(before)),
      post(route + "/commands", { type: "roll", payload: {} }, employee.token, "player"),
    ]);
    assert.deepEqual(outcomes.map(r => r.status).sort(), [200, 400]);
    const state = await store.read(session.code);
    assert.equal(state.events.filter(e => e.type === "dice").length, 1);
    assert.equal(state.phase, "rolling");
    await app.close();
    appClosed = true;
    store = await createStore({ databaseUrl: null, file });
    const reloaded = await store.read(session.code);
    assert.deepEqual(reloaded.order, order);
    assert.deepEqual(reloaded.dice, state.dice);
  } finally {
    if (!appClosed) await app.close();
    await store.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
