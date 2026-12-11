'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildCountryRankings, sameContent } = require('./ranking');

// Read budgets are Firestore billing units, on top of the world board.
const CHANGED_WINDOW_MS = 65 * 60 * 1000; // previous server hour plus overlap
const DAILY_WINDOW_MS = 25 * 3600 * 1000; // daily run: catches countries without a file
const CHANGED_LIMIT = 150; // max changed docs read per normal run (1 read each)
const DAILY_CHANGED_LIMIT = 1500;
const RUN_BUDGET = 250; // country boards per normal run (v2 + v3 files)
const DAILY_BUDGET = 4000; // first run of the UTC day: full refresh
const COUNTRY_DIST_BUDGET = 80; // per-board count-query budget (total count included)
const FULL_TOP = 50; // v2 lists hold up to 50 entries
const FULL_TOP_V3 = 100; // v3 lists hold up to 100 entries
const BOARD_FIXED_READS = FULL_TOP + 1; // top-50 query + min query
const V3_FIXED_READS = 2 * (FULL_TOP_V3 + 1) - FULL_TOP; // v3 top-100 level/score queries + mins, level top-50 shared with v2
const TIME_LIMIT_MS = 120 * 1000; // stop starting countries after this
const PENDING = '_pending.json'; // {pending:[CC...] FIFO, cursor: ISO|null}
const FILE_RE = /^([A-Z]{2})\.json$/;

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((f) => FILE_RE.exec(f)?.[1]).filter(Boolean);
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

const toDate = (t) => (t && t.toDate ? t.toDate() : t);

// Docs written in a window (oldest first) -> Map(country -> changed player count), plus a
// resume cursor when the limit was hit.
async function changedCountries(db, from, inclusive, limit) {
  const snap = await db
    .collection('rank_players')
    .where('updatedAt', inclusive ? '>=' : '>', from)
    .orderBy('updatedAt', 'asc')
    .limit(limit)
    .get();
  const counts = new Map();
  for (const doc of snap.docs) {
    const c = doc.data().country;
    if (typeof c === 'string' && /^[A-Z]{2}$/.test(c)) counts.set(c, (counts.get(c) || 0) + 1);
  }
  const full = snap.docs.length >= limit;
  const cursor = full ? toDate(snap.docs[snap.docs.length - 1].data().updatedAt).toISOString() : null;
  return { counts, cursor, reads: Math.max(1, snap.docs.length) };
}

// Reads needed to start a country, from its previous file: a country below 50 real players per board
// needs no count queries. Unknown or newly grown countries may cost up to 2 x COUNTRY_DIST_BUDGET more
// than assumed, so a run can end at most that far over its budget.
function estimateReads(prev, v3 = false) {
  const fixed = 2 * BOARD_FIXED_READS + (v3 ? V3_FIXED_READS : 0);
  const boards = v3 ? 4 : 2;
  if (!prev) return { need: fixed, huge: false };
  const full = prev.stage.top.length >= FULL_TOP || prev.endless.top.length >= FULL_TOP;
  if (!full) {
    // below 50 per board nothing is counted: each query reads about the previous top lengths (v2 and v3 lists coincide)
    const small = (prev.stage.top.length + prev.endless.top.length + 2) * (v3 ? 2 : 1);
    return { need: Math.min(fixed, small), huge: false };
  }
  const totalCost = Math.ceil(Math.max(prev.stage.total, prev.endless.total) / 1000);
  return { need: fixed + boards * Math.max(COUNTRY_DIST_BUDGET, totalCost), huge: totalCost > COUNTRY_DIST_BUDGET };
}

// Writes `next` to `file` when it changed, deletes the file when `next` is null. Returns true when it wrote.
function syncFile(file, next, removed, cc) {
  const prev = readJson(file);
  if (!next) {
    if (prev) {
      fs.rmSync(file);
      removed?.push(cc);
    }
    return false;
  }
  if (prev && sameContent(prev, next)) return false;
  fs.writeFileSync(file, JSON.stringify(next) + '\n');
  return true;
}

// Recomputes the needed country files in `dir` (v2) and `dir3` (v3, optional); returns what changed. `bots`: botBoards() or {stage:[],endless:[]}.
async function runCountryPass(db, opts) {
  const { dir, dir3 = null, now, bots, daily, timeLimitMs = TIME_LIMIT_MS, clock = Date.now } = opts;
  const changedLimit = opts.changedLimit ?? (daily ? DAILY_CHANGED_LIMIT : CHANGED_LIMIT);
  const budget = opts.budget ?? (daily ? DAILY_BUDGET : RUN_BUDGET);
  const startedAt = clock();
  const files3 = dir3 ? listFiles(dir3) : [];
  const files = [...new Set([...listFiles(dir), ...files3])];
  const state = readJson(path.join(dir, PENDING)) ?? {};
  const pending = state.pending ?? [];
  let changed;
  if (daily) changed = await changedCountries(db, new Date(now.getTime() - DAILY_WINDOW_MS), true, changedLimit);
  else if (state.cursor) changed = await changedCountries(db, new Date(state.cursor), false, changedLimit);
  else changed = await changedCountries(db, new Date(now.getTime() - CHANGED_WINDOW_MS), true, changedLimit);
  const { counts } = changed;

  const todo = new Set([...pending, ...counts.keys()]);
  // A new v3 folder starts from every known country, even when v2 files already exist.
  if (daily || files.length === 0 || (dir3 && files3.length === 0)) {
    for (const c of files) todo.add(c);
    for (const b of [...bots.level, ...bots.endless, ...(dir3 ? bots.endlessScore || [] : [])]) todo.add(b.country);
  }
  const rest = [...todo].filter((c) => !pending.includes(c)).sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || (a < b ? -1 : 1));
  const order = [...pending.filter((c) => todo.has(c)), ...rest];

  const meter = { reads: 0 };
  const written = [];
  const removed = [];
  const removed3 = [];
  const deferred = []; // not processed because of budget/time/error: retried first next run
  fs.mkdirSync(dir, { recursive: true });
  if (dir3) fs.mkdirSync(dir3, { recursive: true });
  for (const cc of order) {
    const file = path.join(dir, cc + '.json');
    const prev = readJson(file);
    const { need, huge } = estimateReads(prev, !!dir3);
    if (huge && !daily) continue; // too expensive for hourly runs; the daily pass refreshes it
    const left = budget - meter.reads;
    if (clock() - startedAt >= timeLimitMs || left <= 0 || left < Math.min(need, budget)) {
      deferred.push(cc);
      continue;
    }
    try {
      const next = await buildCountryRankings(db, cc, now, bots, { distBudget: COUNTRY_DIST_BUDGET, meter, v3: !!dir3 });
      const wrote = syncFile(file, next.v2, removed, cc);
      const wrote3 = dir3 ? syncFile(path.join(dir3, cc + '.json'), next.v3, removed3, cc) : false;
      if (wrote || wrote3) written.push(cc);
      for (const c of removed3.splice(0)) if (!removed.includes(c)) removed.push(c);
    } catch (err) {
      console.error(`country ${cc} failed:`, err);
      deferred.push(cc);
    }
  }

  const nextPending = {
    pending: [...pending.filter((c) => deferred.includes(c)), ...deferred.filter((c) => !pending.includes(c))],
    cursor: changed.cursor,
  };
  const pendingFile = path.join(dir, PENDING);
  if (nextPending.pending.length || nextPending.cursor) {
    const out = JSON.stringify(nextPending) + '\n';
    if (!fs.existsSync(pendingFile) || fs.readFileSync(pendingFile, 'utf8') !== out) fs.writeFileSync(pendingFile, out);
  } else if (fs.existsSync(pendingFile)) {
    fs.rmSync(pendingFile);
  }
  for (const d of [dir, dir3]) if (d && !fs.readdirSync(d).length) fs.rmdirSync(d);
  return { written, removed, skipped: nextPending.pending, cursor: nextPending.cursor, reads: meter.reads, changedReads: changed.reads };
}

// The v1 country files are consumed by no released app; drop them once v2 country files exist.
function dropLegacyDir(dir, legacyDir) {
  if (listFiles(dir).length && fs.existsSync(legacyDir)) fs.rmSync(legacyDir, { recursive: true });
}

module.exports = { dropLegacyDir, runCountryPass, CHANGED_LIMIT, DAILY_CHANGED_LIMIT, RUN_BUDGET, DAILY_BUDGET };
