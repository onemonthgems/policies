'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Firestore } = require('@google-cloud/firestore');
const { buildRanking, sameContent } = require('./ranking');
const { botBoards, botsEnabled } = require('./bots');

const OUT = path.resolve(__dirname, '../../pinballsort/ranking/ranking.json');

async function main() {
  const db = new Firestore({ projectId: 'pinballsort' });
  const now = new Date();
  const next = await buildRanking(db, now, botsEnabled() ? botBoards(now) : null);
  const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
  if (sameContent(prev, next)) {
    console.log('ranking unchanged; file left as is');
    return;
  }
  fs.writeFileSync(OUT, JSON.stringify(next) + '\n');
  console.log(`ranking written: stage total=${next.stage.total}, endless total=${next.endless.total}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
