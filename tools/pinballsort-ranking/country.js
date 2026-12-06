'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildCountryRanking, sameContent } = require('./ranking');

// Read budgets are Firestore billing units, on top of the world board.
const CHANGED_WINDOW_MS = 65 * 60 * 1000; // previous server hour plus overlap
const DAILY_WINDOW_MS = 25 * 3600 * 1000; // daily run: catches countries without a file
const CHANGED_LIMIT = 150; // max changed docs read per normal run (1 read each)
const DAILY_CHANGED_LIMIT = 1500;
const RUN_BUDGET = 300; // country boards per normal run
const DAILY_BUDGET = 2500; // first run of the UTC day: full refresh
const COUNTRY_DIST_BUDGET = 80; // per-board count-query budget (total count included)
const BOARD_FIXED_READS = 21; // top-20 query + min query
const SMALL_COUNTRY_READS = 2 * BOARD_FIXED_READS; // a country below 20 real players per board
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

// Worst-case reads of recomputing a country, from its previous file; 0 when it was small.
function estimateReads(prev) {
  if (!prev) return { need: 0, huge: false };
  const full = prev.stage.top.length >= 20 || prev.endless.top.length >= 20;
  if (!full) return { need: 0, huge: false };
  const totalCost = Math.ceil(Math.max(prev.stage.total, prev.endless.total) / 1000);
  return { need: 2 * (BOARD_FIXED_READS + Math.max(COUNTRY_DIST_BUDGET, totalCost)), huge: totalCost > COUNTRY_DIST_BUDGET };
}

// Recomputes the needed country files in `dir`; returns what changed. `bots`: botBoards() or {stage:[],endless:[]}.
async function runCountryPass(db, opts) {
  const { dir, now, bots, daily, timeLimitMs = TIME_LIMIT_MS, clock = Date.now } = opts;
  const changedLimit = opts.changedLimit ?? (daily ? DAILY_CHANGED_LIMIT : CHANGED_LIMIT);
  const budget = opts.budget ?? (daily ? DAILY_BUDGET : RUN_BUDGET);
  const startedAt = clock();
  const files = listFiles(dir);
  const state = readJson(path.join(dir, PENDING)) ?? {};
  const pending = state.pending ?? [];
  let changed;
  if (daily) changed = await changedCountries(db, new Date(now.getTime() - DAILY_WINDOW_MS), true, changedLimit);
  else if (state.cursor) changed = await changedCountries(db, new Date(state.cursor), false, changedLimit);
  else changed = await changedCountries(db, new Date(now.getTime() - CHANGED_WINDOW_MS), true, changedLimit);
  const { counts } = changed;

  const todo = new Set([...pending, ...counts.keys()]);
  if (daily || files.length === 0) {
    for (const c of files) todo.add(c);
    for (const b of [...bots.stage, ...bots.endless]) todo.add(b.country);
  }
  const rest = [...todo].filter((c) => !pending.includes(c)).sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0) || (a < b ? -1 : 1));
  const order = [...pending.filter((c) => todo.has(c)), ...rest];

  const meter = { reads: 0 };
  const written = [];
  const removed = [];
  const deferred = []; // not processed because of budget/time/error: retried first next run
  fs.mkdirSync(dir, { recursive: true });
  for (const cc of order) {
    const file = path.join(dir, cc + '.json');
    const prev = readJson(file);
    const { need, huge } = estimateReads(prev);
    if (huge && !daily) continue; // too expensive for hourly runs; the daily pass refreshes it
    const left = budget - meter.reads;
    if (clock() - startedAt >= timeLimitMs || left <= 0 || left < need) {
      deferred.push(cc);
      continue;
    }
    try {
      const next = await buildCountryRanking(db, cc, now, bots, { distBudget: COUNTRY_DIST_BUDGET, meter });
      if (!next) {
        if (prev) {
          fs.rmSync(file);
          removed.push(cc);
        }
      } else if (!prev || !sameContent(prev, next)) {
        fs.writeFileSync(file, JSON.stringify(next) + '\n');
        written.push(cc);
      }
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
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  return { written, removed, skipped: nextPending.pending, cursor: nextPending.cursor, reads: meter.reads, changedReads: changed.reads };
}

module.exports = { runCountryPass, CHANGED_LIMIT, DAILY_CHANGED_LIMIT, RUN_BUDGET, DAILY_BUDGET };