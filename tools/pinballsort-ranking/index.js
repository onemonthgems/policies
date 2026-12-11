'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { Firestore } = require('@google-cloud/firestore');
const { buildWorld, sameContent, v1Enabled } = require('./ranking');
const { botBoards, botsEnabled } = require('./bots');
const { runCountryPass, dropLegacyDir } = require('./country');

const RANKING_DIR = path.resolve(__dirname, '../../pinballsort/ranking');
const OUT_V1 = path.join(RANKING_DIR, 'ranking.json');
const OUT_V2 = path.join(RANKING_DIR, 'v2', 'ranking.json');
const COUNTRY_DIR = path.join(RANKING_DIR, 'v2', 'country');
const OUT_V3 = path.join(RANKING_DIR, 'v3', 'ranking.json');
const COUNTRY_DIR_V3 = path.join(RANKING_DIR, 'v3', 'country');
const LEGACY_COUNTRY_DIR = path.join(RANKING_DIR, 'country'); // v1 country files: unused, removed

function publish(file, next) {
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (prev && sameContent(prev, next)) {
    console.log(`${path.relative(RANKING_DIR, file)} unchanged; file left as is`);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next) + '\n');
  console.log(`${path.relative(RANKING_DIR, file)} written: stage total=${next.stage.total}, endless total=${next.endless.total}`);
}

async function main() {
  const db = new Firestore({ projectId: 'pinballsort' });
  const now = new Date();
  const bots = botsEnabled() ? botBoards(now) : null;
  const prevV2 = fs.existsSync(OUT_V2) ? JSON.parse(fs.readFileSync(OUT_V2, 'utf8')) : null;
  const world = await buildWorld(db, now, bots, { v1: v1Enabled(), prev: prevV2 });
  if (world.v1) publish(OUT_V1, world.v1);
  // A v2 failure keeps the old v2 files and must not block v1 or the country pass.
  if (world.v2) publish(OUT_V2, world.v2);
  else if (world.v2Error) {
    console.error(world.v2Error);
    console.log('::warning::v2 world board failed; old v2 file kept');
  }
  if (world.v3) publish(OUT_V3, world.v3);
  else if (world.v3Error) {
    console.error(world.v3Error);
    console.log('::warning::v3 world board failed; old v3 file kept');
  }
  // A country-pass failure must not block publishing the world files written above.
  try {
    const r = await runCountryPass(db, {
      dir: COUNTRY_DIR,
      dir3: COUNTRY_DIR_V3,
      now,
      bots: bots || { stage: [], level: [], endless: [], endlessScore: [] },
      daily: now.getUTCHours() === 0,
    });
    console.log(`country pass: ${JSON.stringify(r)}`);
    dropLegacyDir(COUNTRY_DIR, LEGACY_COUNTRY_DIR);
  } catch (err) {
    console.error(err);
    console.log('::warning::country pass failed');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
