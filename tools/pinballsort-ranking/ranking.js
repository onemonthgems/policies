'use strict';
const crypto = require('node:crypto');

const TOP_V1 = 20; // v1 files (1.0.13 app)
const TOP_V2 = 50;
const TOP_V3 = 100;
const MIN_LEVEL = 10; // stage boards (v2, v3) list level >= 10 only
const SCORE_STEPS = 40; // log-spaced endlessScore thresholds
const TIER_UNIT = 1e13;
const MAX_TIER = 12;
const STAGE_STEPS = 20;
const STAGE_GAP_STEPS = 30; // steps between the lowest real player and the lowest bot
const ENDLESS_RAW_STEPS = 30; // per tier
const TIER_RAW_CEIL = 20000; // highest raw score sampled in tiers below the 20th place's tier
const DIST_READ_BUDGET = 500; // default per board for buildBoard callers
// Per world board: total query + dist counts (top/min queries are extra). v1 and v2 endless share one
// set of count queries, so its budget is spent once; the stage boards have a board each.
// The v1 stage board (1.0.13 only, until users update) keeps the coarse 150 budget at scale: accepted.
// The level board's budget is for count queries; its expected total query is added on top in buildWorld.
const WORLD_DIST_BUDGET = { stage: 150, level: 100, endless: 500, score: 500 };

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

// endlessPoints is a plain number (score * 1000 + level digits): log-spaced steps in score units from the lowest
// value up to the last listed place; every listed value is added as an exact threshold by boardView.
function scoreThresholds(minV, top) {
  const lo = Math.max(1, Math.floor(minV / 1000));
  const hi = Math.floor(top[top.length - 1].value / 1000);
  const set = new Set([minV]);
  for (const s of logSteps(lo, Math.max(lo, hi), SCORE_STEPS)) {
    const th = s * 1000;
    if (th > minV && th <= top[0].value) set.add(th);
  }
  return [...set].sort((a, b) => a - b);
}

// stage = cumulative score (v1); level = highest cleared stage (v2), ties by score, then by who reached
// the level first (levelAt, server time stamped when the level rose; updatedAt moves with every write).
const KINDS = {
  stage: { field: 'stage', thresholds: stageThresholds },
  level: { field: 'level', min: MIN_LEVEL, score: 'stage', at: 'levelAt', thresholds: stageThresholds },
  endless: { field: 'endless', thresholds: endlessThresholds },
  // endlessPoints: sum-multiplier scores (1.0.19+); the endlessScore field of 1.0.18 used the product multiplier and is ignored.
  endlessScore: { field: 'endlessPoints', thresholds: scoreThresholds },
};

function sanitize(doc, kind) {
  const d = doc.data();
  const country = typeof d.country === 'string' && /^[A-Z]{2}$/.test(d.country) ? d.country : '';
  return {
    id: playerId(doc.id),
    name: Array.from(String(d.name).trim()).slice(0, 40).join(''),
    country,
    value: d[kind.field],
    score: kind.score ? d[kind.score] : 0,
    at: kind.at ? +(d[kind.at].toDate ? d[kind.at].toDate() : d[kind.at]) : 0,
  };
}

const memo = (fn) => {
  let p;
  return () => (p ??= fn());
};

// Queries of one board, run at most once each even when several published views (top 20 for v1,
// top 50 for v2) are built from them. `meter` is billed like Firestore: >=1 read per query, 1 per 1000 counted.
function boardContext(db, kind, { country = null, meter, maxTop }) {
  const all = db.collection('rank_players');
  const col = country ? all.where('country', '==', country) : all;
  const { field } = kind;
  // Listed players only: value >= kind.min (stage boards: level >= 10), else any positive value.
  const listed = (q) => (kind.min ? q.where(field, '>=', kind.min) : q.where(field, '>', 0));
  const counted = new Map();
  let billed = 0; // total query + every count actually sent, shared by all views of this context
  const countOf = (key, q) => {
    if (!counted.has(key)) {
      counted.set(
        key,
        q
          .count()
          .get()
          .then((s) => {
            const n = s.data().count;
            const cost = Math.ceil(n / 1000) || 1;
            meter.reads += cost;
            billed += cost;
            return n;
          }),
      );
    }
    return counted.get(key);
  };
  return {
    billed: () => billed,
    cached: (th) => counted.has('>=' + th) || counted.has('<' + th),
    cachedBelow: (th) => !counted.has('>=' + th) && counted.has('<' + th),
    top: memo(async () => {
      let q = listed(col).orderBy(field, 'desc');
      if (kind.score) q = q.orderBy(kind.score, 'desc');
      const snap = await q.orderBy(kind.at ?? 'updatedAt', 'asc').limit(maxTop).get();
      meter.reads += Math.max(1, snap.docs.length);
      return snap.docs.map((doc) => sanitize(doc, kind));
    }),
    total: memo(() => countOf('total', listed(col))),
    min: memo(async () => {
      // Needs (country ASC, field ASC) for country boards; the count queries use it too.
      const snap = await listed(col).orderBy(field, 'asc').limit(1).get();
      meter.reads += 1;
      return snap.docs[0].data()[field];
    }),
    countGte: (th) => countOf('>=' + th, col.where(field, '>=', th)),
    // Listed players with value < th: the cheaper query when most of the board is at or above th.
    countBelow: (th) => countOf('<' + th, listed(col).where(field, '<', th)),
  };
}

// One published board (top `topN`) built from a shared context.
// `bots`: [{id,name,country,value,score?}] ranked together with the real players.
async function boardView(ctx, kind, bots, { topN, distBudget, adaptive = false }) {
  const liveBots = bots.filter((b) => b.value > 0);
  const snap = await ctx.top();
  if (snap.length === 0 && liveBots.length === 0) return { total: 0, top: [], dist: [] };
  const realTop = snap.slice(0, topN);
  // Fewer than topN docs means the snapshot holds every real player: no count queries needed.
  const allLocal = realTop.length < topN;
  const realVn = realTop.length ? realTop[realTop.length - 1].value : Infinity;
  // Real players come first and the sort is stable: on equal value, score and levelAt a real player outranks a bot.
  const top = [...realTop, ...liveBots]
    .sort((a, b) => b.value - a.value || (b.score || 0) - (a.score || 0) || (a.at || 0) - (b.at || 0))
    .slice(0, topN)
    .map(({ id, name, country, value }) => ({ id, name, country, value }));

  const botsAtOrAbove = (th) => liveBots.filter((b) => b.value >= th).length;
  const realLocalAtOrAbove = (th) => realTop.filter((p) => p.value >= th).length;
  const realTotal = allLocal ? realTop.length : await ctx.total();
  let total = realTotal + liveBots.length;
  const botMin = Math.min(...liveBots.map((b) => b.value));
  let realMin = Infinity;
  if (allLocal) {
    if (realTop.length) realMin = realVn;
  } else {
    realMin = await ctx.min();
  }
  const minV = Math.min(botMin, realMin);

  const thresholds = kind.thresholds(minV, top, botMin);
  // Count cost is ~1 read per 1000 matches and grows as the threshold drops, so go
  // from the top down. A count can never match more than `total` docs, so skip
  // any query whose worst case would cross the budget. The lowest entry
  // (min value -> total) is already known and free.
  const worstCase = Math.ceil(realTotal / 1000) || 1;
  // `adaptive` (v2): counts only grow towards lower thresholds, so the last real count `last` bounds the next
  // one. A count at or above th costs at least ceil(last/1000); once more than half the board is at or above
  // th, count the players below it instead (at most total - last). v1 keeps the plain worst-case gate so its
  // output stays byte-identical.
  const dist = [];
  let last = realTop.length;
  for (const th of thresholds.filter((t) => t > minV).reverse()) {
    // Everything above the last real value is inside the snapshot, so it is counted for free.
    if (allLocal || th > realVn) {
      dist.push([th, realLocalAtOrAbove(th) + botsAtOrAbove(th)]);
      continue;
    }
    let c;
    if (!adaptive) {
      // Counts another view already sent are free; the total query is billed in ctx.billed() too.
      if (!ctx.cached(th) && ctx.billed() + worstCase > distBudget) continue;
      c = await ctx.countGte(th);
    } else {
      const below = ctx.cached(th) ? ctx.cachedBelow(th) : last * 2 >= realTotal;
      const lowest = ctx.cached(th) ? 0 : below ? 1 : Math.ceil(last / 1000) || 1;
      if (ctx.billed() + lowest > distBudget) continue;
      c = below ? Math.max(0, realTotal - (await ctx.countBelow(th))) : await ctx.countGte(th);
      last = Math.max(last, c);
    }
    dist.push([th, c + botsAtOrAbove(th)]);
  }  // Every distinct value in the merged top list is a threshold with an exact local count, so
  // small boards stay fine-grained. Values at or below the last real value are not exact
  // (ties and unseen docs), so they only count when every real doc is in the snapshot.
  const have = new Set(dist.map(([t]) => t));
  for (const { value } of top) {
    if (value <= minV || have.has(value) || (!allLocal && value <= realVn)) continue;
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

// `field`: 'stage' | 'level' | 'endless'.
// `opts.country`: restrict real players to one country (caller passes only that country's bots).
// `opts.topN`: list length (default 20). `opts.distBudget`: per-board read budget for count queries.
// `opts.meter`: {reads} accumulator.
async function buildBoard(db, field, bots = [], opts = {}) {
  const { country = null, distBudget = DIST_READ_BUDGET, meter = { reads: 0 }, topN = TOP_V1, adaptive = false } = opts;
  const kind = KINDS[field];
  const ctx = boardContext(db, kind, { country, meter, maxTop: topN });
  return boardView(ctx, kind, bots, { topN, distBudget, adaptive });
}

const NO_BOTS = { stage: [], level: [], endless: [], endlessScore: [] };

// Both world files from one set of queries: v1 (score stage board + endless, top 20) and
// v2 (level stage board + endless, top 50). The endless top-50 snapshot, total, min and counts feed both,
// and their count budget is spent once: v1 runs first and spends exactly what it always did, v2 gets the
// remainder plus every count v1 already sent.
// `bots`: bots.botBoards() or null to publish real players only. `prev`: previous v2 world file (or null).
// A v1 error rejects; a v2 error is returned as v2Error so the caller still publishes v1.
// v3 (new app): level board (>= 10) and endlessScore board, top 100. The level board's queries are shared with v2
// (one top-100 query, v2 reads its first 50) and v2 runs first, so v3 only adds what it needs beyond v2's counts.
// A v3 error is returned as v3Error and never blocks the older files.
async function buildWorld(db, now = new Date(), bots = null, { v1 = true, v2 = true, v3 = true, meter = { reads: 0 }, prev = null } = {}) {
  const b = { ...NO_BOTS, ...bots };
  const updatedAt = now.toISOString();
  const endlessCtx = boardContext(db, KINDS.endless, { meter, maxTop: v2 ? TOP_V2 : TOP_V1 });
  const levelCtx = boardContext(db, KINDS.level, { meter, maxTop: v3 ? TOP_V3 : TOP_V2 });
  // The level total is billed against the board's budget, so add what it is expected to cost.
  const totalCost = prev ? Math.ceil(prev.stage.total / 1000) : 0;
  const out = { v1: null, v2: null, v3: null, v2Error: null, v3Error: null };
  if (v1) {
    const ctx = boardContext(db, KINDS.stage, { meter, maxTop: TOP_V1 });
    const [stage, endless] = await Promise.all([
      boardView(ctx, KINDS.stage, b.stage, { topN: TOP_V1, distBudget: WORLD_DIST_BUDGET.stage }),
      boardView(endlessCtx, KINDS.endless, b.endless, { topN: TOP_V1, distBudget: WORLD_DIST_BUDGET.endless }),
    ]);
    out.v1 = { v: 1, updatedAt, stage, endless };
  }
  if (v2) {
    try {
      const [stage, endless] = await Promise.all([
        boardView(levelCtx, KINDS.level, b.level, {
          topN: TOP_V2, distBudget: WORLD_DIST_BUDGET.level + totalCost, adaptive: true,
        }),
        boardView(endlessCtx, KINDS.endless, b.endless, {
          topN: TOP_V2, distBudget: WORLD_DIST_BUDGET.endless, adaptive: true,
        }),
      ]);
      out.v2 = { v: 2, updatedAt, stage, endless };
    } catch (err) {
      out.v2Error = err;
    }
  }
  if (v3) {
    try {
      const scoreCtx = boardContext(db, KINDS.endlessScore, { meter, maxTop: TOP_V3 });
      const [stage, endless] = await Promise.all([
        boardView(levelCtx, KINDS.level, b.level, {
          topN: TOP_V3, distBudget: 2 * WORLD_DIST_BUDGET.level + totalCost, adaptive: true,
        }),
        boardView(scoreCtx, KINDS.endlessScore, b.endlessScore, {
          topN: TOP_V3, distBudget: WORLD_DIST_BUDGET.score, adaptive: true,
        }),
      ]);
      out.v3 = { v: 3, updatedAt, stage, endless };
    } catch (err) {
      out.v3Error = err;
    }
  }
  return out;
}
// v1 world file only.
async function buildRanking(db, now = new Date(), bots = null) {
  return (await buildWorld(db, now, bots, { v2: false })).v1;
}

// One country's v2 and (opts.v3) v3 file contents; each is null when the country has no listed real players
// and no bots on either of its boards. The level board's queries are shared (top 100 query, v2 reads its first 50).
async function buildCountryRankings(db, country, now, bots, opts = {}) {
  const { v3 = false, distBudget = DIST_READ_BUDGET, meter = { reads: 0 } } = opts;
  const mine = (list = []) => list.filter((b) => b.country === country);
  const ctx = (kind, maxTop) => boardContext(db, kind, { country, meter, maxTop });
  const levelCtx = ctx(KINDS.level, v3 ? TOP_V3 : TOP_V2);
  const view = (c, kind, list, topN, budget) => boardView(c, kind, list, { topN, distBudget: budget, adaptive: true });
  const file = (v, stage, endless) =>
    stage.total === 0 && endless.total === 0 ? null : { v, updatedAt: now.toISOString(), country, stage, endless };
  const stage2 = await view(levelCtx, KINDS.level, mine(bots.level), TOP_V2, distBudget);
  const endless2 = await view(ctx(KINDS.endless, TOP_V2), KINDS.endless, mine(bots.endless), TOP_V2, distBudget);
  const out = { v2: file(2, stage2, endless2), v3: null };
  if (v3) {
    const stage3 = await view(levelCtx, KINDS.level, mine(bots.level), TOP_V3, 2 * distBudget);
    const endless3 = await view(ctx(KINDS.endlessScore, TOP_V3), KINDS.endlessScore, mine(bots.endlessScore), TOP_V3, distBudget);
    out.v3 = file(3, stage3, endless3);
  }
  return out;
}

// One country's v2 file content.
async function buildCountryRanking(db, country, now, bots, opts = {}) {
  return (await buildCountryRankings(db, country, now, bots, { ...opts, v3: false })).v2;
}

// Compare published content ignoring updatedAt.
function sameContent(a, b) {
  const strip = (x) => JSON.stringify({ ...x, updatedAt: null });
  return strip(a) === strip(b);
}

// 1.0.13 keeps reading the v1 files; set {"v1": false} in config.json (or RANKING_V1=0) to stop producing them.
function v1Enabled(env = process.env, config = require('./config.json')) {
  if (env.RANKING_V1 !== undefined && env.RANKING_V1 !== '') return env.RANKING_V1 !== '0';
  return config.v1 !== false;
}

module.exports = {
  buildRanking, buildWorld, buildBoard, buildCountryRanking, buildCountryRankings, sameContent, v1Enabled, playerId,
  logSteps, endlessThresholds, stageThresholds, scoreThresholds, TOP_V1, TOP_V2, TOP_V3, MIN_LEVEL,
};