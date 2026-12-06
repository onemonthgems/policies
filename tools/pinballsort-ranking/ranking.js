'use strict';
const crypto = require('node:crypto');

const TOP_N = 20;
const TIER_UNIT = 1e13;
const MAX_TIER = 12;
const STAGE_STEPS = 20;
const ENDLESS_RAW_STEPS = 8;
const DIST_READ_BUDGET = 500; // per board, total query + dist counts (top/min queries add ~21)

function playerId(uid) {
  return crypto.createHash('sha256').update(uid, 'utf8').digest('hex').slice(0, 12);
}

// Integers log-spaced from lo to hi inclusive (lo >= 1), unique, ascending.
function logSteps(lo, hi, n) {
  if (hi <= lo) return [lo];
  const out = new Set();
  for (let i = 0; i < n; i++) {
    out.add(Math.round(lo * Math.pow(hi / lo, i / (n - 1))));
  }
  out.add(lo);
  out.add(hi);
  return [...out].sort((a, b) => a - b);
}

function stageThresholds(minV, top) {
  return logSteps(minV, top[top.length - 1].value, STAGE_STEPS);
}

// Encoded endless: tier*1e13 + raw*1000 + ... Tier boundaries first, then raw
// sub-steps inside the tier of the last top entry.
function endlessThresholds(minV, top) {
  const maxV = top[0].value;
  const v20 = top[top.length - 1].value;
  const set = new Set([minV]);
  for (let t = 1; t <= MAX_TIER; t++) {
    const th = t * TIER_UNIT;
    if (th > minV && th <= maxV) set.add(th);
  }
  const base = Math.floor(v20 / TIER_UNIT) * TIER_UNIT;
  const raw20 = Math.floor((v20 - base) / 1000);
  if (raw20 >= 1) {
    for (const r of logSteps(1, raw20, ENDLESS_RAW_STEPS)) {
      const th = base + r * 1000;
      if (th > minV && th <= maxV) set.add(th);
    }
  }
  return [...set].sort((a, b) => a - b);
}

function sanitize(doc, field) {
  const d = doc.data();
  const country = typeof d.country === 'string' && /^[A-Z]{2}$/.test(d.country) ? d.country : '';
  return {
    id: playerId(doc.id),
    name: Array.from(String(d.name).trim()).slice(0, 40).join(''),
    country,
    value: d[field],
  };
}

// `bots`: optional [{id,name,country,value}] ranked together with the real players.
async function buildBoard(db, field, bots = []) {
  const col = db.collection('rank_players');
  const positive = () => col.where(field, '>', 0);
  const countOf = async (q) => (await q.count().get()).data().count;
  const liveBots = bots.filter((b) => b.value > 0);

  const topSnap = await col
    .where(field, '>', 0)
    .orderBy(field, 'desc')
    .orderBy('updatedAt', 'asc')
    .limit(TOP_N)
    .get();
  if (topSnap.empty && liveBots.length === 0) return { total: 0, top: [], dist: [] };
  const realEmpty = topSnap.empty;
  // Real players come first and the sort is stable: on equal value a real player outranks a bot.
  const top = [...topSnap.docs.map((doc) => sanitize(doc, field)), ...liveBots]
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_N)
    .map(({ id, name, country, value }) => ({ id, name, country, value }));

  const botsAtOrAbove = (th) => liveBots.filter((b) => b.value >= th).length;
  const realTotal = realEmpty ? 0 : await countOf(positive());
  let total = realTotal + liveBots.length;
  // The total query itself is billed (1 read per 1000 matches) against the budget.
  let spent = realEmpty ? 0 : Math.ceil(realTotal / 1000) || 1;
  let minV = Math.min(...liveBots.map((b) => b.value), Infinity);
  if (!realEmpty) {
    const minSnap = await col.where(field, '>', 0).orderBy(field, 'asc').limit(1).get();
    minV = Math.min(minV, minSnap.docs[0].data()[field]);
  }

  const thresholds = field === 'stage' ? stageThresholds(minV, top) : endlessThresholds(minV, top);
  // Count cost is ~1 read per 1000 matches and grows as the threshold drops, so go
  // from the top down. A count can never match more than `total` docs, so skip
  // any query whose worst case would cross the budget. The lowest entry
  // (min value -> total) is already known and free.
  const worstCase = Math.ceil(realTotal / 1000) || 1;
  const dist = [];
  for (const th of thresholds.filter((t) => t > minV).reverse()) {
    if (realEmpty) {
      dist.push([th, botsAtOrAbove(th)]);
      continue;
    }
    if (spent + worstCase > DIST_READ_BUDGET) continue;
    const c = await countOf(col.where(field, '>=', th));
    spent += Math.ceil(c / 1000) || 1;
    dist.push([th, c + botsAtOrAbove(th)]);
  }
  dist.push([minV, total]);
  // Counts run at different instants; make them monotone and total >= every count.
  total = Math.max(total, ...dist.map(([, c]) => c));
  dist[dist.length - 1][1] = total;
  for (let i = dist.length - 2; i >= 0; i--) dist[i][1] = Math.min(dist[i][1], dist[i + 1][1]);
  return { total, top, dist };
}

// `bots`: optional {stage:[], endless:[]} from bots.botBoards(); omit to publish real players only.
async function buildRanking(db, now = new Date(), bots = null) {
  const [stage, endless] = await Promise.all([
    buildBoard(db, 'stage', bots ? bots.stage : []),
    buildBoard(db, 'endless', bots ? bots.endless : []),
  ]);
  return { v: 1, updatedAt: now.toISOString(), stage, endless };
}

// Compare published content ignoring updatedAt.
function sameContent(a, b) {
  const strip = (x) => JSON.stringify({ ...x, updatedAt: null });
  return strip(a) === strip(b);
}

module.exports = { buildRanking, buildBoard, sameContent, playerId, logSteps, endlessThresholds, stageThresholds };
