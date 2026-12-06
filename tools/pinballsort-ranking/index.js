'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Firestore } = require('@google-cloud/firestore');
const { buildRanking, sameContent } = require('./ranking');
const { botBoards, botsEnabled } = require('./bots');

const { runCountryPass } = require('./country');

const COUNTRY_DIR = path.resolve(__dirname, '../../pinballsort/ranking/country');
const OUT = path.resolve(__dirname, '../../pinballsort/ranking/ranking.json');

async function main() {
  const db = new Firestore({ projectId: 'pinballsort' });
  const now = new Date();
  const bots = botsEnabled() ? botBoards(now) : null;
  const next = await buildRanking(db, now, bots);
  const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  if (sameContent(prev, next)) {
    console.log('ranking unchanged; file left as is');
  } else {
    fs.writeFileSync(OUT, JSON.stringify(next) + '\n');
    console.log(`ranking written: stage total=${next.stage.total}, endless total=${next.endless.total}`);
  }
  // A country-pass failure must not block publishing the world file written above.
  try {
    const r = await runCountryPass(db, {
      dir: COUNTRY_DIR,
      now,
      bots: bots || { stage: [], endless: [] },
      daily: now.getUTCHours() === 0,
    });
    console.log(`country pass: ${JSON.stringify(r)}`);
  } catch (err) {
    console.error(err);
    console.log('::warning::country pass failed');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
