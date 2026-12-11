export const ACTIVITY_DICE_WEIGHTS = Object.freeze([10, 12, 16, 22, 22, 18]);

export function activityDiceWeights({ position, quizTiles, quizCount = 0, lastRoll, lastTeamRoll, priorTeamRoll }) {
  const quizWeight = quizCount === 0 ? 32 : quizCount === 1 ? 4 : 1;
  return ACTIVITY_DICE_WEIGHTS.map((base, index) => {
    const value = index + 1;
    const landingWeight = quizTiles.includes(position + value) ? quizWeight : 8;
    // Stacking both penalties also covers a team following its own previous roll.
    const alternate = value === priorTeamRoll && value !== lastTeamRoll;
    const repeatPenalty = (value === lastRoll ? 4 : 1) * (value === lastTeamRoll ? 2 : 1) * (alternate ? 2 : 1);
    return base * landingWeight * (8 / repeatPenalty);
  });
}

export function dieFromTicket(ticket, weights = ACTIVITY_DICE_WEIGHTS) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!Number.isInteger(ticket) || ticket < 0 || ticket >= total)
    throw new RangeError("Dice ticket is outside the distribution");
  let boundary = 0;
  for (let index = 0; index < weights.length; index++) {
    boundary += weights[index];
    if (ticket < boundary) return index + 1;
  }
  throw new RangeError("Invalid dice distribution");
}
