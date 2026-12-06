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

const BOTS = BOT_DEFS.map(([name, country, cap, lv, pct], n) => {
  const [p, b, r] = lv.split('').map(Number);
  // Every in-game score step is a multiple of 5, so raw scores are too.
  const rawCap = 5 * Math.round((PUZZLE_COLORS[p] * 3 * CUP_SCORE * (pct / 100)) / 5);
  return {
    n,
    id: crypto.createHash('sha256').update('pinballsort-bot:' + n, 'utf8').digest('hex').slice(0, 12),
    name,
    country,
    stageCap: cap,
    stageStart: Math.max(1, Math.round(cap * (0.25 + 0.05 * (n % 5)))),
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

// Highest cleared stage (v2 stage board); the score below is the total after exactly these stages.
function levelValue(bot, d) {
  return grow(bot.stageStart, bot.stageCap, bot.days, d);
}

// UTC midnight of the first day the bot stood at its current level (growth is monotone).
function levelAtValue(bot, d) {
  const level = levelValue(bot, d);
  let day = 0;
  while (levelValue(bot, day) < level) day++;
  return EPOCH_MS + day * 86400000;
}

function stageValue(bot, d) {
  return stageTotalAfter(levelValue(bot, d)) + bot.stageOffset;
}

function endlessValue(bot, d) {
  const raw = 5 * Math.floor(grow(bot.rawStart, bot.rawCap, bot.days, d) / 5);
  const [p, b, r] = bot.levels;
  return (p + b + r) * 1e13 + raw * 1000 + p * 100 + b * 10 + r;
}

function botBoards(now) {
  const d = daysSinceEpoch(now);
  const mk = (fn) => BOTS.map((bot) => ({ id: bot.id, name: bot.name, country: bot.country, value: fn(bot, d) }));
  // level bots carry score and levelAt (ms) so equal levels order like real players.
  const level = BOTS.map((bot) => ({ id: bot.id, name: bot.name, country: bot.country, value: levelValue(bot, d), score: stageValue(bot, d), at: levelAtValue(bot, d) }));
  return { stage: mk(stageValue), level, endless: mk(endlessValue) };
}

// Bots switch. Default on. To turn them off without repo admin rights, commit
// `{"bots": false}` in tools/pinballsort-ranking/config.json. The env var RANKING_BOTS
// ("0" = off, anything else non-empty = on) overrides the file when it is set.
function botsEnabled(env = process.env, config = require('./config.json')) {
  if (env.RANKING_BOTS !== undefined && env.RANKING_BOTS !== '') return env.RANKING_BOTS !== '0';
  return config.bots !== false;
}

module.exports = { BOTS, botBoards, botsEnabled, levelValue, stageValue, endlessValue, stageTotalAfter, daysSinceEpoch };
