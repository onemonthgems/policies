'use strict';
const crypto = require('node:crypto');

// Bot players that keep the published ranking from looking empty. Values are pure
// functions of the UTC date, so the feed changes at most once per day.
//
// Score scales come from the game (PinballSort Assets/_Project/Scripts):
// - one sorted ball = 20 (GameSim.cs:630) + 100 when the drained ball was wanted
//   (GameSim.cs:551); a cleared cup (6 balls, Layout.cs:17) = +300 (GameSim.cs:636),
//   so a cup is worth 6*120+300 = 1020, plus ~8% pinball bonuses -> CUP_SCORE 1100.
// - a won stage scores about Cups(stage)*CUP_SCORE (StageTable.cs:53-58 for Cups);
//   the stage total is the sum of won stages (ProgressSave.AddStageTotal, :74).
// - endless runs have Colors*3 cups (Difficulty.cs:44; colors by puzzle level
//   :14-19), so a perfect run is ~cups*CUP_SCORE; encoding is ProgressSave.Encode (:85).
const EPOCH_MS = Date.UTC(2026, 11, 6);
const CUP_SCORE = 1100;
const TABLE_SIZE = 81;
const FIRST_CUPS = [8, 9, 11, 8, 12, 10, 13, 9, 14, 11, 15, 10, 16, 12, 17, 13, 18, 14, 16, 20];
const PUZZLE_COLORS = [2, 3, 4, 5, 5];

function stageCups(s) {
  const k = ((s - 1) % TABLE_SIZE) + 1;
  if (k === TABLE_SIZE) return 25;
  return FIRST_CUPS[(k - 1) % 20] + (s <= 20 ? 0 : 2);
}

// Total score after clearing stages 1..n.
function stageTotalAfter(n) {
  let t = 0;
  for (let s = 1; s <= n; s++) t += stageCups(s) * CUP_SCORE;
  return t;
}

// [name, country, stages cleared at plateau, puzzle/pinball/pressure levels, endless raw cap as % of a perfect run]
const BOT_DEFS = [
  ['하늘별', 'KR', 55, '322', 85], ['Starfall', 'US', 1, '000', 60], ['Kuroneko', 'JP', 12, '221', 70],
  ['Lucía', 'MX', 30, '212', 90], ['小夜子', 'TW', 4, '110', 55], ['Tiago_BR', 'BR', 19, '211', 75],
  ['ผักกาด', 'TH', 8, '100', 65], ['PixelFox', 'DE', 40, '332', 80], ['마루야', 'KR', 3, '011', 50],
  ['Budi_ID', 'ID', 14, '121', 70], ['Elif.k', 'TR', 23, '222', 95], ['Sakurako', 'JP', 2, '010', 60],
  ['Jules', 'FR', 16, '111', 85], ['Minh Anh', 'VN', 6, '110', 70], ['LunaTic', 'US', 48, '422', 75],
  ['Raj_07', 'IN', 9, '210', 90], ['Kasia', 'PL', 1, '001', 55], ['도윤이', 'KR', 21, '321', 80],
  ['ねこまる', 'JP', 5, '100', 65], ['Mateo92', 'ES', 13, '121', 60], ['Cosmo_K', 'CA', 34, '231', 85],
  ['มินท์', 'TH', 3, '110', 75], ['Hanna_W', 'DE', 17, '211', 70], ['Andi', 'ID', 9, '011', 90],
  ['Zeynep', 'TR', 2, '000', 80], ['小雨醬', 'TW', 26, '212', 65], ['Giulia', 'IT', 7, '111', 60],
  ['Jake_AU', 'AU', 15, '221', 95], ['Maple', 'GB', 18, '120', 70], ['Ryu', 'JP', 4, '010', 85],
  ['Yoonie', 'KR', 11, '211', 55], ['Nattapon', 'TH', 1, '000', 75], ['Chloé', 'FR', 9, '110', 80],
  ['Flipzinho', 'BR', 8, '101', 70], ['Marco', 'MX', 6, '100', 60], ['Sofi_PH', 'PH', 12, '112', 90],
  ['Oliver_UK', 'GB', 3, '000', 65], ['Dimas', 'ID', 7, '011', 85], ['Linh', 'VN', 5, '110', 75],
  ['Ana_BR', 'BR', 6, '001', 60],
];

// Bots 40..99 (name, country, puzzle/pinball/pressure levels, endless raw cap %). They only appear on the v3 boards
// and the level boards, never in v1 or the old-encoding endless board.
const EXTRA_DEFS = [
  ['Nova_Lee', 'KR', '210', 80], ['Tomás', 'AR', '121', 70], ['Kenji', 'JP', '332', 85], ['Ploy', 'TH', '110', 65],
  ['Rafa_ES', 'ES', '222', 90], ['Mei_Ling', 'SG', '011', 75], ['Oskar', 'SE', '211', 60], ['Aylin', 'TR', '121', 80],
  ['Hiro_88', 'JP', '311', 70], ['Dara', 'KH', '100', 55], ['Priya_S', 'IN', '221', 85], ['Lukas', 'DE', '122', 65],
  ['Bianca', 'BR', '212', 75], ['Sven', 'NO', '010', 60], ['Nguyen_T', 'VN', '231', 90], ['Camila', 'CL', '111', 70],
  ['Hyunwoo', 'KR', '322', 80], ['Isa_NL', 'NL', '120', 55], ['Yuna', 'JP', '212', 95], ['Dmitri', 'KZ', '201', 65],
  ['Farah', 'MY', '110', 75], ['Ethan_US', 'US', '421', 85], ['Lola', 'ES', '011', 60], ['Joon', 'KR', '233', 70],
  ['Pim', 'TH', '101', 80], ['Valeria', 'CO', '220', 65], ['Arda', 'TR', '112', 90], ['Kaito', 'JP', '330', 75],
  ['Sana_PK', 'PK', '100', 60], ['Emre', 'TR', '211', 85], ['Daniela', 'MX', '121', 70], ['Wei_TW', 'TW', '222', 55],
  ['Noor', 'AE', '010', 65], ['Finn_IE', 'IE', '311', 80], ['Haeun', 'KR', '121', 75], ['Rin', 'JP', '111', 90],
  ['Thiago', 'BR', '321', 70], ['Anya', 'RU', '200', 60], ['Kwan', 'TH', '012', 85], ['Leo_IT', 'IT', '231', 65],
  ['Mina_P', 'PH', '110', 75], ['Ben_NZ', 'NZ', '221', 80], ['Soraya', 'EG', '101', 70], ['Jin_SG', 'SG', '212', 85],
  ['Olivia_C', 'CA', '122', 60], ['Aarav', 'IN', '111', 90], ['Seoyeon', 'KR', '431', 75], ['Bruno_PT', 'PT', '210', 70],
  ['Lan', 'VN', '011', 65], ['Mika', 'FI', '121', 80], ['Pablo', 'AR', '322', 70], ['Yui', 'JP', '100', 55],
  ['Citra', 'ID', '221', 85], ['Rosa_MX', 'MX', '112', 60], ['Hamza', 'SA', '010', 75], ['Ines', 'PT', '211', 90],
  ['Taro', 'JP', '421', 65], ['Dewi_ID', 'ID', '120', 70], ['Alex_AU', 'AU', '332', 80], ['Jisoo', 'KR', '222', 85],
];
const LEGACY_COUNT = BOT_DEFS.length; // v1 and the old-encoding endless board keep exactly these bots
const BOT_COUNT = LEGACY_COUNT + EXTRA_DEFS.length;
const MIN_LEVEL = 10; // the stage boards list level >= 10 only
const MAX_PLATEAU = 60;

// Plateau level of the bot standing at rank k (0 = best) once every bot has grown; the last rank is exactly MIN_LEVEL.
const plateauAtRank = (k) => MIN_LEVEL + Math.round((MAX_PLATEAU - MIN_LEVEL) * Math.pow((BOT_COUNT - 1 - k) / (BOT_COUNT - 1), 1.3));

// Endless score multipliers by level 0..4 (shared contract with the game client).
const PUZZLE_MULT = [0.15, 0.31792, 0.865536, 3.026878, 13.597115];
const PINBALL_MULT = [0.1725, 0.365607, 0.995366, 3.48091, 15.636682];
const PRESSURE_MULT = [0.198375, 0.420449, 1.144671, 4.003046, 17.982184];
const MAX_SCALED_CENTI = 9e12;

const BOTS = [
  ...BOT_DEFS,
  ...EXTRA_DEFS.map(([name, country, lv, pct]) => [name, country, null, lv, pct]),
].map(([name, country, cap, lv, pct], n) => {
  const [p, b, r] = lv.split('').map(Number);
  // Every in-game score step is a multiple of 5, so raw scores are too.
  const rawCap = 5 * Math.round((PUZZLE_COLORS[p] * 3 * CUP_SCORE * (pct / 100)) / 5);
  const lvCap = plateauAtRank((n * 37) % BOT_COUNT); // 37 is coprime with 100: a permutation of the ranks
  return {
    n,
    id: crypto.createHash('sha256').update('pinballsort-bot:' + n, 'utf8').digest('hex').slice(0, 12),
    name,
    country,
    ...(cap === null ? {} : { stageCap: cap, stageStart: Math.max(1, Math.round(cap * (0.25 + 0.05 * (n % 5)))) }),
    levelCap: lvCap,
    levelStart: Math.max(MIN_LEVEL, Math.round(lvCap * (0.25 + 0.05 * (n % 5)))),
    days: 30 + ((n * 7) % 31), // plateau after 30..60 days
    levels: [p, b, r],
    rawCap,
    rawStart: 5 * Math.round((rawCap * (0.45 + 0.05 * (n % 6))) / 5),
    // Fixed per-bot extra points (5..995, step 5; 199 is prime so n*47 mod 199 never repeats for n<199)
    // keep stage totals from being exact multiples of the cup score and rule out ties between bots.
    stageOffset: 5 * (1 + ((n * 47) % 199)),
  };
});

function daysSinceEpoch(now) {
  return Math.max(0, Math.floor((now.getTime() - EPOCH_MS) / 86400000));
}

function grow(start, cap, days, d) {
  return start + Math.floor(((cap - start) * Math.min(d, days)) / days);
}

// Highest cleared stage on the level boards (v2/v3), always >= MIN_LEVEL.
function levelValue(bot, d) {
  return grow(bot.levelStart, bot.levelCap, bot.days, d);
}

// UTC midnight of the first day the bot stood at its current level (growth is monotone).
function levelAtValue(bot, d) {
  const level = levelValue(bot, d);
  let day = 0;
  while (levelValue(bot, day) < level) day++;
  return EPOCH_MS + day * 86400000;
}

// Level-board tie-break score: total after exactly the bot's level.
function levelScore(bot, d) {
  return stageTotalAfter(levelValue(bot, d)) + bot.stageOffset;
}

// v1 cumulative score (legacy bots only): stages cleared by the original growth curve.
function stageValue(bot, d) {
  return stageTotalAfter(grow(bot.stageStart, bot.stageCap, bot.days, d)) + bot.stageOffset;
}

function rawScore(bot, d) {
  return 5 * Math.floor(grow(bot.rawStart, bot.rawCap, bot.days, d) / 5);
}

// Old tier-first encoding (v1 and v2 endless boards).
function endlessValue(bot, d) {
  const [p, b, r] = bot.levels;
  return (p + b + r) * 1e13 + rawScore(bot, d) * 1000 + p * 100 + b * 10 + r;
}

// v3 ranking value (contract: min(points * 100, 9e12) * 1000 + p*100 + b*10 + r, points = ceil(raw * (puzzle + pinball + pressure multipliers))).
// The relative epsilon keeps a float-noisy exact integer product from being bumped to the next point.
function endlessScoreValue(bot, d) {
  const [p, b, r] = bot.levels;
  const scaled = rawScore(bot, d) * (PUZZLE_MULT[p] + PINBALL_MULT[b] + PRESSURE_MULT[r]);
  return Math.min(Math.ceil(scaled * (1 - 1e-12)) * 100, MAX_SCALED_CENTI) * 1000 + p * 100 + b * 10 + r;
}

function botBoards(now) {
  const d = daysSinceEpoch(now);
  const legacy = BOTS.slice(0, LEGACY_COUNT);
  const mk = (list, fn) => list.map((bot) => ({ id: bot.id, name: bot.name, country: bot.country, value: fn(bot, d) }));
  // level bots carry score and levelAt (ms) so equal levels order like real players; listed in board order.
  const level = BOTS.map((bot) => ({ id: bot.id, name: bot.name, country: bot.country, value: levelValue(bot, d), score: levelScore(bot, d), at: levelAtValue(bot, d), n: bot.n }))
    .sort((a, b) => b.value - a.value || b.score - a.score || a.at - b.at || a.n - b.n)
    .map(({ n, ...rest }) => rest);
  const endlessScore = mk(BOTS, endlessScoreValue).sort((a, b) => b.value - a.value);
  return { stage: mk(legacy, stageValue), level, endless: mk(legacy, endlessValue), endlessScore };
}
// Bots switch. Default on. To turn them off without repo admin rights, commit
// `{"bots": false}` in tools/pinballsort-ranking/config.json. The env var RANKING_BOTS
// ("0" = off, anything else non-empty = on) overrides the file when it is set.
function botsEnabled(env = process.env, config = require('./config.json')) {
  if (env.RANKING_BOTS !== undefined && env.RANKING_BOTS !== '') return env.RANKING_BOTS !== '0';
  return config.bots !== false;
}

module.exports = {
  BOTS, LEGACY_COUNT, MIN_LEVEL, botBoards, botsEnabled, levelValue, levelScore, stageValue, endlessValue, endlessScoreValue,
  stageTotalAfter, daysSinceEpoch,
};
