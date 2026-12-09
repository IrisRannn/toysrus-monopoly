import { randomInt } from "node:crypto";
import { activityDiceWeights, dieFromTicket } from "../../shared/diceRules.js";

export function rollActivityDie(context = { position: 0, quizTiles: [] }) {
  const weights = activityDiceWeights(context);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return dieFromTicket(randomInt(total), weights);
}
