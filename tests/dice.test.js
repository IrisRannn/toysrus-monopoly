import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIVITY_DICE_WEIGHTS, activityDiceWeights, dieFromTicket } from "../shared/diceRules.js";
import { newRoom, command, publicState, tick } from "../server/lib/engine.js";
test("all six numbers remain possible and tickets follow their configured weights", () => {
  const counts = [0, 0, 0, 0, 0, 0];
  for (let ticket = 0; ticket < 100; ticket++) counts[dieFromTicket(ticket) - 1]++;
  assert.deepEqual(counts, [10, 12, 16, 22, 22, 18]);
  assert.deepEqual(ACTIVITY_DICE_WEIGHTS, counts);
  for (const bad of [-1, 100, 0.5, NaN, Infinity]) assert.throws(() => dieFromTicket(bad), RangeError);
});
test("unplayed quiz targets are favored and previous numbers have smaller chances", () => {
  const weights = (lastRoll, lastTeamRoll, priorTeamRoll) => activityDiceWeights({
    position: 0, quizTiles: [4], lastRoll, lastTeamRoll, priorTeamRoll,
  });
  const base = weights();
  assert.equal(base[3], 4 * base[4]);
  const adjusted = weights(4, 5);
  assert.equal(adjusted[3], base[3] / 4);
  assert.equal(adjusted[4], base[4] / 2);
  assert.equal(weights(4, 4)[3], base[3] / 8);
  assert.equal(weights(6, 5, 4)[3], base[3] / 2);
  assert.equal(weights(6, 4, 4)[3], base[3] / 2);
  assert(adjusted.every((weight) => weight > 0));
  const afterQuiz = (quizCount) => activityDiceWeights({ position: 0, quizTiles: [4], quizCount });
  assert.equal(afterQuiz(1)[3], base[3] / 8);
  assert.equal(afterQuiz(2)[3], base[3] / 32);
  assert.equal(afterQuiz(2)[4], base[4]);
  assert(afterQuiz(2).every((weight) => weight > 0));
  const draws = adjusted.map(() => 0);
  for (let ticket = 0; ticket < adjusted.reduce((a, b) => a + b); ticket++)
    draws[dieFromTicket(ticket, adjusted) - 1]++;
  assert.deepEqual(draws, adjusted);
});
test("dice context tracks the current team and restores history after cancel or reset", () => {
  const s = newRoom("123456", "host"), host = { role: "host" };
  command(s, host, "start", {}, 1000);
  const dice = { team: "east", turnId: s.turnId };
  command(s, host, "hostDice", { ...dice, value: 4 }, 1000);
  command(s, host, "cancelDice");
  assert.equal(s.diceHistory.last, null);
  s.diceHistory = { last: 5, byTeam: { east: 6 } };
  s.teams.east.position = 10;
  s.questions = s.questions.filter((q) => q.tile === 12);
  s.usedQuestions = s.questions.map((q) => q.id);
  s.players.rep = { id: "rep", team: "east", nickname: "代表" };
  s.teams.east.representativeId = "rep";
  command(s, { role: "player", playerId: "rep" }, "roll", {}, 1000, (context) => {
    assert.deepEqual(context, { position: 10, quizTiles: [], quizCount: 0, lastRoll: 5, lastTeamRoll: 6, priorTeamRoll: undefined });
    return 3;
  });
  assert.equal(s.diceHistory.byTeam.east, 3);
  command(s, host, "cancelDice");
  command(s, host, "reset", { confirm: s.code });
  assert.deepEqual(s.diceHistory, { last: null, byTeam: {} });
  assert.deepEqual(s.quizTeams, {});
});
test("starting a quiz records the team's opportunity for the current game only", () => {
  const s = newRoom("123456", "host"), host = { role: "host" };
  command(s, host, "start", {}, 1000);
  const dice = { team: "east", turnId: s.turnId };
  command(s, host, "hostRoll", dice, 1000, (context) => {
    assert.deepEqual(context.quizTiles, [4]);
    return 4;
  });
  for (let i = 0; i < 3; i++) tick(s, s.transitionAt);
  assert.equal(s.phase, "quiz_ready");
  command(s, host, "startQuiz");
  assert.deepEqual(s.quizTeams, { east: 1 });
});
test("Shanghai physical dice stay literal", () => {
  const s = newRoom("123456", "host");
  s.currentTeam = "shanghai";
  command(s, { role: "host" }, "start", {}, 1000);
  command(s, { role: "host" }, "physicalDice", { value: 1 }, 1000);
  assert.equal(s.dice.value, 1);
  assert.equal(s.diceHistory.last, 1);
  tick(s, s.transitionAt);
  assert.equal(s.movement.duration, 900);
  assert(s.movement.id);
  assert.equal(publicState(s, { role: "host" }).dice.value, 1);
});
