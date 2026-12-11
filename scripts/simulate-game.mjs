import { TEAM_ORDER, QUIZ_TILES, clampPosition, landing } from "../shared/gameRules.js";
import { activityDiceWeights, dieFromTicket } from "../shared/diceRules.js";

const games = Number(process.env.SIMULATION_GAMES || 50000);
const accuracy = Number(process.env.SIMULATION_ACCURACY || 0.8);
if (!Number.isInteger(games) || games < 1 || games > 1000000 || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1)
  throw Error("Use 1–1000000 games and an answer accuracy between 0 and 1");

const previousWeights = [4, 4, 4, 4, 64, 20];
const physicalWeights = [1, 1, 1, 1, 1, 1];
const percent = (n, total) => Number((100 * n / total).toFixed(2));

function simulate(adaptive) {
  let seed = 31415927;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const opportunities = TEAM_ORDER.map(() => 0);
  let allTeams = 0, allOnlineTeams = 0, turns = 0, unfinished = 0, onlineTeamsOverTwo = 0;
  let adjacentRolls = 0, adjacentRepeats = 0, teamRolls = 0, teamRepeats = 0;
  for (let game = 0; game < games; game++) {
    const positions = TEAM_ORDER.map(() => 0);
    const quizCounts = TEAM_ORDER.map(() => 0);
    const lastTeamRolls = [];
    const priorTeamRolls = [];
    let lastRoll, finished = false;
    for (let turn = 0; !finished && turn < 100; turn++) {
      const team = turn % TEAM_ORDER.length;
      const online = TEAM_ORDER[team] !== "shanghai";
      const lastTeamRoll = lastTeamRolls[team];
      const weights = !online ? physicalWeights : adaptive ? activityDiceWeights({
        position: positions[team],
        quizTiles: QUIZ_TILES,
        quizCount: quizCounts[team],
        lastRoll,
        lastTeamRoll,
        priorTeamRoll: priorTeamRolls[team],
      }) : previousWeights;
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      const roll = dieFromTicket(Math.floor(random() * total), weights);
      if (online && lastRoll) {
        adjacentRolls++;
        adjacentRepeats += Number(roll === lastRoll);
      }
      if (online && lastTeamRoll) {
        teamRolls++;
        teamRepeats += Number(roll === lastTeamRoll);
      }
      priorTeamRolls[team] = lastTeamRoll;
      lastRoll = lastTeamRolls[team] = roll;
      let position = clampPosition(positions[team] + roll);
      const tile = landing(position);
      if (tile.type === "quiz") {
        quizCounts[team]++;
        if (random() < accuracy) position = tile.id === 15 ? 20 : clampPosition(position + tile.effect);
      } else if (tile.type === "reward" || tile.type === "penalty") {
        position = clampPosition(position + tile.effect);
      }
      positions[team] = position;
      turns++;
      finished = position === 20;
    }
    for (const [team, count] of quizCounts.entries()) opportunities[team] += Number(count > 0);
    const onlineCounts = quizCounts.slice(0, -1);
    onlineTeamsOverTwo += onlineCounts.filter((count) => count > 2).length;
    allTeams += Number(quizCounts.every(Boolean));
    allOnlineTeams += Number(onlineCounts.every(Boolean));
    unfinished += Number(!finished);
  }
  return {
    quizOpportunityPercent: Object.fromEntries(TEAM_ORDER.map((team, i) => [team, percent(opportunities[i], games)])),
    allTeamsQuizPercent: percent(allTeams, games),
    allOnlineTeamsQuizPercent: percent(allOnlineTeams, games),
    onlineTeamOverTwoQuizzesPercent: percent(onlineTeamsOverTwo, games * (TEAM_ORDER.length - 1)),
    repeatPreviousRollPercent: percent(adjacentRepeats, adjacentRolls),
    repeatOwnPreviousRollPercent: percent(teamRepeats, teamRolls),
    meanTurns: Number((turns / games).toFixed(2)),
    unfinished,
  };
}

console.log(JSON.stringify({
  games,
  answerAccuracy: accuracy,
  previousRules: simulate(false),
  currentRules: simulate(true),
}, null, 2));
