'use strict';
// node simulate.js [players...]: reads of one world run (v1 + v2) on synthetic players, mocked Firestore.
const { mockDb } = require('./mockdb');
const { buildWorld } = require('./ranking');
const { botBoards } = require('./bots');
const { enc } = require('./testdata');

const NOW = new Date('2026-12-10T05:05:00Z');
const OLD = new Date('2026-12-01T00:00:00Z');

function players(n) {
  let s = 12345;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  return Array.from({ length: n }, (_, i) => {
    const level = 1 + Math.floor(80 * Math.pow(rnd(), 3));
    const tier = Math.min(5, Math.floor(rnd() * rnd() * 6));
    return {
      id: 'u' + i,
      data: {
        name: 'P' + i, country: '', stage: level * 700 + Math.floor(rnd() * 600),
        endless: enc(tier, 0, 0, 100 + Math.floor(rnd() * 15000)), v: 1,
        updatedAt: new Date(OLD.getTime() + i * 1000), level, levelAt: new Date(OLD.getTime() + Math.floor(rnd() * 1e6) * 1000),
      },
    };
  });
}

async function run(n) {
  const db = mockDb(players(n));
  const bots = botBoards(NOW);
  // Steady state: each run uses the previous run's v2 file for its cost estimates.
  let w = await buildWorld(db, NOW, bots, { meter: { reads: 0 } });
  let meter;
  for (let i = 0; i < 4; i++) {
    meter = { reads: 0 };
    w = await buildWorld(db, NOW, bots, { meter, prev: w.v2 });
  }
  return { n, reads: meter.reads, levelDist: w.v2.stage.dist.length, endlessDist: w.v2.endless.dist.length, v1Stage: w.v1.stage.dist.length, v1Endless: w.v1.endless.dist.length };
}

module.exports = { players };
if (require.main === module) (async () => {
  for (const n of process.argv.slice(2).map(Number).length ? process.argv.slice(2).map(Number) : [5000, 20000, 60000, 150000]) console.log(JSON.stringify(await run(n)));
})();