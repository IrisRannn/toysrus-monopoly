import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../server/index.js";
import { newRoom, command } from "../server/lib/engine.js";
import { hash } from "../server/lib/auth.js";

test("answer deadline uses server receipt time while acknowledgement still waits for persistence", async () => {
  const code = "471903", credential = "synthetic-player-token";
  let state = newRoom(code, "test-host");
  state.players.p0 = { id: "p0", nickname: "截止前提交", team: "east", tokenHash: hash(credential) };
  command(state, { role: "host" }, "start");
  state.teams.east.position = 4;
  state.phase = "quiz_ready";
  command(state, { role: "host" }, "startQuiz", { seconds: 30 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let batched = false;
  const store = {
    kind: "test",
    codes: async () => [], // Isolate the command from the periodic deadline timer.
    read: async () => structuredClone(state),
    async mutate(_code, fn, options) {
      batched = options?.batch === true;
      entered.resolve();
      await release.promise;
      const copy = structuredClone(state);
      fn(copy);
      state = copy;
      return state;
    },
    close: async () => {},
  };
  const app = await createApp({ store });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  try {
    state.quiz.endsAt = Date.now() + 300;
    let acknowledged = false;
    const request = () => fetch(`http://127.0.0.1:${app.server.address().port}/api/rooms/${code}/commands`, {
      method: "POST", headers: { "Content-Type": "application/json", "x-game-role": "player", Authorization: `Bearer ${credential}` },
      body: JSON.stringify({ type: "answer", payload: { option: "A", ballotId: state.quiz.ballotId } }),
    });
    const response = request().then((value) => { acknowledged = true; return value; });
    await entered.promise;
    await delay(Math.max(0, state.quiz.endsAt - Date.now() + 20));
    assert.equal(acknowledged, false);
    release.resolve();
    assert.equal((await response).status, 200);
    assert.equal(batched, true);
    assert(state.quiz.answers.p0.at < state.quiz.endsAt);
    assert(Date.now() >= state.quiz.endsAt);
    assert.equal((await request()).status, 400, "A newly received late answer must still be rejected");
  } finally {
    release.resolve();
    await app.close();
  }
});
