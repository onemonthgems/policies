'use strict';
const crypto = require('node:crypto');

const TOP_N = 20;
const TIER_UNIT = 1e13;
const MAX_TIER = 12;
const STAGE_STEPS = 20;
const STAGE_GAP_STEPS = 30; // steps between the lowest real player and the lowest bot
const ENDLESS_RAW_STEPS = 30; // per tier
const TIER_RAW_CEIL = 20000; // highest raw score sampled in tiers below the 20th place's tier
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

// With bots the crowd sits above the lowest bot, so the real-only range below it gets
// its own few steps and the rest go to the bot range up to the 20th place.
function stageThresholds(minV, top, botMin = Infinity) {
  const v20 = top[top.length - 1].value;
  if (botMin > minV && botMin < v20) {
    return [...new Set([...logSteps(minV, botMin, STAGE_GAP_STEPS), ...logSteps(botMin, v20, STAGE_STEPS)])].sort(
      (a, b) => a - b,
    );
  }
  return logSteps(minV, v20, STAGE_STEPS);
}

// Encoded endless: tier*1e13 + raw*1000 + ... Tier boundaries first, then raw
// sub-steps inside every tier from the lowest value's tier up to the 20th place's tier.
function endlessThresholds(minV, top) {
  const maxV = top[0].value;
  const v20 = top[top.length - 1].value;
  const set = new Set([minV]);
  for (let t = 1; t <= MAX_TIER; t++) {
    const th = t * TIER_UNIT;
    if (th > minV && th <= maxV) set.add(th);
  }
  const minTier = Math.floor(minV / TIER_UNIT);
  const topTier = Math.floor(v20 / TIER_UNIT);
  for (let t = minTier; t <= topTier; t++) {
    const base = t * TIER_UNIT;
    const lo = t === minTier ? Math.max(1, Math.floor((minV - base) / 1000)) : 100;
    const hi = t === topTier ? Math.floor((v20 - base) / 1000) : TIER_RAW_CEIL;
    if (hi < 1 || hi < lo) continue;
    for (const r of logSteps(lo, hi, ENDLESS_RAW_STEPS)) {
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
// `opts.country`: restrict real players to one country (caller passes only that country's bots).
// `opts.distBudget`: per-board read budget for count queries (default DIST_READ_BUDGET).
// `opts.meter`: {reads} accumulator, billed like Firestore (>=1 read per query, 1 per 1000 counted).
async function buildBoard(db, field, bots = [], opts = {}) {
  const { country = null, distBudget = DIST_READ_BUDGET, meter = { reads: 0 } } = opts;
  const all = db.collection('rank_players');
  const col = country ? all.where('country', '==', country) : all;
  const positive = () => col.where(field, '>', 0);
  const countOf = async (q) => {
    const n = (await q.count().get()).data().count;
    meter.reads += Math.ceil(n / 1000) || 1;
    return n;
  };
  const liveBots = bots.filter((b) => b.value > 0);

  const topSnap = await col
    .where(field, '>', 0)
    .orderBy(field, 'desc')
    .orderBy('updatedAt', 'asc')
    .limit(TOP_N)
    .get();
  meter.reads += Math.max(1, topSnap.docs.length);
  if (topSnap.empty && liveBots.length === 0) return { total: 0, top: [], dist: [] };
  const realTop = topSnap.docs.map((doc) => sanitize(doc, field));
  // Fewer than TOP_N docs means the snapshot holds every real player: no count queries needed.
  const allLocal = realTop.length < TOP_N;
  const realV20 = realTop.length ? realTop[realTop.length - 1].value : Infinity;
  // Real players come first and the sort is stable: on equal value a real player outranks a bot.
  const top = [...realTop, ...liveBots]
    .sort((a, b) => b.value - a.value)
    .slice(0, TOP_N)
    .map(({ id, name, country, value }) => ({ id, name, country, value }));

  const botsAtOrAbove = (th) => liveBots.filter((b) => b.value >= th).length;
  const realLocalAtOrAbove = (th) => realTop.filter((p) => p.value >= th).length;
  const realTotal = allLocal ? realTop.length : await countOf(positive());
  let total = realTotal + liveBots.length;
  // The total query itself is billed (1 read per 1000 matches) against the budget.
  let spent = allLocal ? 0 : Math.ceil(realTotal / 1000) || 1;
  const botMin = Math.min(...liveBots.map((b) => b.value));
  let realMin = Infinity;
  if (allLocal) {
    if (realTop.length) realMin = realV20;
  } else {
    // Country queries need the (country ASC, field ASC) index; count queries use it too.
    const minSnap = await col.where(field, '>', 0).orderBy(field, 'asc').limit(1).get();
    meter.reads += 1;
    realMin = minSnap.docs[0].data()[field];
  }
  const minV = Math.min(botMin, realMin);

  const thresholds = field === 'stage' ? stageThresholds(minV, top, botMin) : endlessThresholds(minV, top);
  // Count cost is ~1 read per 1000 matches and grows as the threshold drops, so go
  // from the top down. A count can never match more than `total` docs, so skip
  // any query whose worst case would cross the budget. The lowest entry
  // (min value -> total) is already known and free.
  const worstCase = Math.ceil(realTotal / 1000) || 1;
  const dist = [];
  for (const th of thresholds.filter((t) => t > minV).reverse()) {
    // Everything above the 20th real value is inside the snapshot, so it is counted for free.
    if (allLocal || th > realV20) {
      dist.push([th, realLocalAtOrAbove(th) + botsAtOrAbove(th)]);
      continue;
    }
    if (spent + worstCase > distBudget) continue;
    const c = await countOf(col.where(field, '>=', th));
    spent += Math.ceil(c / 1000) || 1;
    dist.push([th, c + botsAtOrAbove(th)]);
  }
  // Every distinct value in the merged top list is a threshold with an exact local count, so
  // small boards stay fine-grained. Values at or below the 20th real value are not exact
  // (ties and unseen docs), so they only count when every real doc is in the snapshot.
  const have = new Set(dist.map(([t]) => t));
  for (const { value } of top) {
    if (value <= minV || have.has(value) || (!allLocal && value <= realV20)) continue;
    have.add(value);
    dist.push([value, realLocalAtOrAbove(value) + botsAtOrAbove(value)]);
  }
  dist.sort((a, b) => b[0] - a[0]);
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

// One country's file content, or null when it has no real players and no bots on either board.
async function buildCountryRanking(db, country, now, bots, opts = {}) {
  const mine = (list) => list.filter((b) => b.country === country);
  const o = { ...opts, country };
  const stage = await buildBoard(db, 'stage', mine(bots.stage), o);
  const endless = await buildBoard(db, 'endless', mine(bots.endless), o);
  if (stage.total === 0 && endless.total === 0) return null;
  return { v: 1, updatedAt: now.toISOString(), country, stage, endless };
}

// Compare published content ignoring updatedAt.
function sameContent(a, b) {
  const strip = (x) => JSON.stringify({ ...x, updatedAt: null });
  return strip(a) === strip(b);
}

module.exports = { buildRanking, buildBoard, buildCountryRanking, sameContent, playerId, logSteps, endlessThresholds, stageThresholds };
