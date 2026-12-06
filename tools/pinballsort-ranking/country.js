'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildCountryRanking, sameContent } = require('./ranking');

// Read budget (Firestore billing units) of the country pass, on top of the world board.
const CHANGED_WINDOW_MS = 65 * 60 * 1000; // previous server hour plus overlap
const CHANGED_LIMIT = 150; // max changed docs read per run (1 read each)
const RUN_BUDGET = 300; // country boards per normal run
const DAILY_BUDGET = 2500; // first run of the UTC day: full refresh
const COUNTRY_DIST_BUDGET = 80; // per-board count-query budget for a country
const MIN_DIST_BUDGET = 10; // below this a country is not started
const BOARD_FIXED_READS = 21; // top-20 query + min query
const PENDING = '_pending.json'; // countries skipped for budget, retried next run
const FILE_RE = /^([A-Z]{2})\.json$/;

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map((f) => FILE_RE.exec(f)?.[1]).filter(Boolean);
}

function readJson(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

// Docs written since the previous server hour -> Map(country -> changed player count).
async function changedCountries(db, now, limit) {
  const snap = await db
    .collection('rank_players')
    .where('updatedAt', '>=', new Date(now.getTime() - CHANGED_WINDOW_MS))
    .orderBy('updatedAt', 'desc')
    .limit(limit)
    .get();
  const counts = new Map();
  for (const doc of snap.docs) {
    const c = doc.data().country;
    if (typeof c === 'string' && /^[A-Z]{2}$/.test(c)) counts.set(c, (counts.get(c) || 0) + 1);
  }
  return { counts, reads: Math.max(1, snap.docs.length) };
}

// Recomputes the needed country files in `dir`; returns what changed. `bots`: botBoards() or {stage:[],endless:[]}.
async function runCountryPass(db, { dir, now, bots, daily, changedLimit = CHANGED_LIMIT, budget }) {
  budget = budget ?? (daily ? DAILY_BUDGET : RUN_BUDGET);
  const files = listFiles(dir);
  const pending = readJson(path.join(dir, PENDING))?.pending ?? [];
  const { counts, reads: changedReads } = await changedCountries(db, now, changedLimit);

  const todo = new Set([...counts.keys(), ...pending]);
  if (daily || files.length === 0) {
    for (const c of files) todo.add(c);
    for (const b of [...bots.stage, ...bots.endless]) todo.add(b.country);
  }
  const prio = (c) => (pending.includes(c) ? 1e9 : 0) + (counts.get(c) || 0);
  const order = [...todo].sort((a, b) => prio(b) - prio(a) || (a < b ? -1 : 1));

  const meter = { reads: 0 };
  const written = [];
  const removed = [];
  const skipped = [];
  fs.mkdirSync(dir, { recursive: true });
  for (const cc of order) {
    // Two boards, each at most BOARD_FIXED_READS + distBudget reads.
    const distBudget = Math.min(COUNTRY_DIST_BUDGET, Math.floor((budget - meter.reads) / 2) - BOARD_FIXED_READS);
    if (distBudget < MIN_DIST_BUDGET) {
      skipped.push(cc);
      continue;
    }
    const next = await buildCountryRanking(db, cc, now, bots, { distBudget, meter });
    const file = path.join(dir, cc + '.json');
    const prev = readJson(file);
    if (!next) {
      if (prev) {
        fs.rmSync(file);
        removed.push(cc);
      }
    } else if (!prev || !sameContent(prev, next)) {
      fs.writeFileSync(file, JSON.stringify(next) + '\n');
      written.push(cc);
    }
  }

  const pendingFile = path.join(dir, PENDING);
  skipped.sort();
  if (skipped.length) {
    if (JSON.stringify(skipped) !== JSON.stringify(pending)) {
      fs.writeFileSync(pendingFile, JSON.stringify({ pending: skipped }) + '\n');
    }
  } else if (fs.existsSync(pendingFile)) {
    fs.rmSync(pendingFile);
  }
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  return { written, removed, skipped, reads: meter.reads, changedReads };
}

module.exports = { runCountryPass, CHANGED_LIMIT, RUN_BUDGET, DAILY_BUDGET };
