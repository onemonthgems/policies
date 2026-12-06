'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mockDb } = require('./mockdb');
const { playerId, buildRanking } = require('./ranking');
const { botBoards, BOTS } = require('./bots');
const { runCountryPass, CHANGED_LIMIT, RUN_BUDGET } = require('./country');

const NOW = new Date('2026-12-10T05:05:00Z');
const OLD = new Date('2026-12-01T00:00:00Z');
const RECENT = new Date('2026-12-10T04:30:00Z');
const bots = botBoards(NOW);
const noBots = { stage: [], endless: [] };
const enc = (p, f, r, raw) => (p + f + r) * 1e13 + raw * 1000 + p * 100 + f * 10 + r;
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cty-')), 'country');
const read = (dir, cc) => JSON.parse(fs.readFileSync(path.join(dir, cc + '.json'), 'utf8'));
const has = (dir, cc) => fs.existsSync(path.join(dir, cc + '.json'));

function player(i, country, updatedAt = OLD, stage = 100 + i * 13, endless = enc(1, 1, 1, 100 + i * 7)) {
  return { id: 'u' + i, data: { name: 'P' + i, country, stage, endless, v: 1, updatedAt } };
}
function spread(n, countries, at = RECENT) {
  return Array.from({ length: n }, (_, i) => player(i, countries[i % countries.length], at));
}

test('country boards: only that country, bots merged, "" world-only, schema', async () => {
  const docs = [...spread(60, ['KR', 'ZZ', '']), player(900, 'KR', OLD, 0, 0)];
  const dir = tmp();
  await runCountryPass(mockDb(docs), { dir, now: NOW, bots, daily: true });
  const kr = read(dir, 'KR');
  assert.deepEqual(Object.keys(kr), ['v', 'updatedAt', 'country', 'stage', 'endless']);
  assert.equal(kr.country, 'KR');
  const krBotsStage = bots.stage.filter((b) => b.country === 'KR');
  const real = docs.filter((d) => d.data.country === 'KR' && d.data.stage > 0);
  assert.equal(kr.stage.total, real.length + krBotsStage.length);
  const expected = [
    ...real.map((d) => ({ id: playerId(d.id), value: d.data.stage })),
    ...krBotsStage.map((b) => ({ id: b.id, value: b.value })),
  ].sort((a, b) => b.value - a.value);
  assert.deepEqual(kr.stage.top.map((t) => [t.id, t.value]), expected.slice(0, 20).map((t) => [t.id, t.value]));
  assert.ok(kr.stage.top.every((t) => t.country === 'KR'));
  for (const [th, c] of kr.stage.dist) assert.equal(c, expected.filter((e) => e.value >= th).length);
  assert.equal(kr.stage.dist[kr.stage.dist.length - 1][1], kr.stage.total);
  assert.ok(has(dir, 'ZZ'));
  assert.ok(!has(dir, ''), 'no file for empty country');
  assert.ok(!fs.readdirSync(dir).some((f) => f.length !== 7 && f !== '_pending.json'));
  const zz = read(dir, 'ZZ');
  assert.ok(zz.stage.top.every((t) => t.country === 'ZZ'));
});

test('bot-only country has a file with zero real players; world board unchanged', async () => {
  const dir = tmp();
  const db = mockDb([player(1, 'ZZ')]);
  await runCountryPass(db, { dir, now: NOW, bots, daily: true });
  const kr = read(dir, 'KR');
  const krBots = bots.stage.filter((b) => b.country === 'KR');
  assert.equal(kr.stage.total, krBots.length);
  assert.ok(kr.stage.top.every((t) => BOTS.some((b) => b.id === t.id)));
  assert.ok(has(dir, 'PH'));
  const world = await buildRanking(mockDb([player(1, 'ZZ')]), NOW, bots);
  assert.equal(world.stage.total, 1 + bots.stage.length);
  assert.ok(!('country' in world));
});

test('no real players and no bots -> no file; emptied country file is deleted', async () => {
  const dir = tmp();
  const docs = [player(1, 'ZA', RECENT), player(2, 'ZB', RECENT)];
  await runCountryPass(mockDb(docs), { dir, now: NOW, bots: noBots, daily: false });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['ZA.json', 'ZB.json']);
  docs.shift(); // ZA player gone; ZB changes
  docs[0].data.updatedAt = RECENT;
  docs.push(player(3, 'ZA', RECENT, 0, 0)); // ZA doc remains but scores nothing, and it changed
  const r = await runCountryPass(mockDb(docs), { dir, now: NOW, bots: noBots, daily: false });
  assert.deepEqual(r.removed, ['ZA']);
  assert.ok(!has(dir, 'ZA') && has(dir, 'ZB'));
});

test('normal run recomputes only changed countries; unchanged content is not rewritten', async () => {
  const dir = tmp();
  const docs = spread(90, ['AA', 'BB', 'CC']);
  await runCountryPass(mockDb(docs), { dir, now: NOW, bots: noBots, daily: false });
  docs.forEach((d) => (d.data.updatedAt = OLD));
  const before = fs.readFileSync(path.join(dir, 'AA.json'), 'utf8');
  docs[1].data.stage = 99999; // BB player improves
  docs[1].data.updatedAt = new Date(NOW.getTime() + 3000e3);
  const db = mockDb(docs);
  const r = await runCountryPass(db, { dir, now: new Date(NOW.getTime() + 3600e3), bots: noBots, daily: false });
  assert.deepEqual(r.written, ['BB']);
  assert.equal(read(dir, 'BB').stage.top[0].value, 99999);
  assert.equal(fs.readFileSync(path.join(dir, 'AA.json'), 'utf8'), before);
  // same changed doc again (65-min overlap): recomputed, but content identical -> nothing written
  const r2 = await runCountryPass(mockDb(docs), { dir, now: new Date(NOW.getTime() + 3600e3), bots: noBots, daily: false });
  assert.deepEqual(r2.written, []);
  assert.equal(r2.changedReads, 1);
});

test('daily run refreshes stale files and bot countries', async () => {
  const dir = tmp();
  const docs = spread(30, ['AA', 'BB']);
  await runCountryPass(mockDb(docs), { dir, now: NOW, bots: noBots, daily: false });
  docs.forEach((d) => (d.data.updatedAt = OLD));
  docs[0].data.stage = 77777; // missed run: AA changed long ago, never seen
  const normal = await runCountryPass(mockDb(docs), { dir, now: NOW, bots: noBots, daily: false });
  assert.deepEqual(normal.written, []);
  const daily = await runCountryPass(mockDb(docs), { dir, now: NOW, bots, daily: true });
  assert.ok(daily.written.includes('AA') && daily.written.includes('KR') && daily.written.includes('US'));
  assert.ok(!daily.written.includes('BB'));
  assert.equal(read(dir, 'AA').stage.top[0].value, 77777);
});

test('budget cap skips countries, keeps old files, retries them next run', async () => {
  const dir = tmp();
  const ccs = ['AA', 'BB', 'CC', 'DD', 'EE', 'FF', 'GG', 'HH'];
  const docs = ccs.flatMap((cc, k) => Array.from({ length: 40 }, (_, i) => player(k * 100 + i, cc, RECENT)));
  const db = mockDb(docs);
  const r = await runCountryPass(db, { dir, now: NOW, bots: noBots, daily: false, budget: 300, changedLimit: 1000 });
  assert.ok(r.skipped.length > 0 && r.written.length > 0);
  assert.ok(r.reads <= 300 + 60, 'overshoot bounded by count-query rounding: ' + r.reads);
  assert.equal(r.written.length + r.skipped.length, ccs.length);
  const pending = JSON.parse(fs.readFileSync(path.join(dir, '_pending.json'), 'utf8')).pending;
  assert.deepEqual(pending, r.skipped);
  for (const cc of r.skipped) assert.ok(!has(dir, cc + ''));
  // next hour: nothing changed in the window, pending ones still get done first
  const later = new Date(NOW.getTime() + 3 * 3600e3);
  const r2 = await runCountryPass(mockDb(docs), { dir, now: later, bots: noBots, daily: false, budget: 300, changedLimit: 1000 });
  for (const cc of pending.slice(0, r2.written.length)) assert.ok(has(dir, cc));
  let left = r2.skipped;
  for (let i = 0; i < 5 && left.length; i++) {
    left = (await runCountryPass(mockDb(docs), { dir, now: later, bots: noBots, daily: false, budget: 300, changedLimit: 1000 })).skipped;
  }
  assert.deepEqual(left, []);
  assert.ok(!fs.existsSync(path.join(dir, '_pending.json')));
  assert.deepEqual(fs.readdirSync(dir).sort(), ccs.map((c) => c + '.json'));
});

test('read counts: small countries are local; large ones stay inside the budget', async () => {
  const small = mockDb(spread(30, ['AA', 'BB', 'CC']).map((d) => ({ ...d, data: { ...d.data, updatedAt: RECENT } })));
  const dir = tmp();
  const r = await runCountryPass(small, { dir, now: NOW, bots: noBots, daily: false });
  assert.equal(small.stats.counts, 0, 'fewer than 20 real docs per board -> no count queries');
  // 1 changed query (30 docs) + per country 2 boards x 10 docs
  assert.equal(small.stats.reads, 30 + 3 * 2 * 10);
  assert.equal(r.reads, 3 * 2 * 10);

  const big = mockDb(
    spread(20000, ['AA', 'BB', 'CC', 'DD', 'EE']).map((d, i) => ({ ...d, data: { ...d.data, updatedAt: i < 500 ? RECENT : OLD } })),
  );
  const r2 = await runCountryPass(big, { dir: tmp(), now: NOW, bots: noBots, daily: false });
  console.log('large run: changed reads', r2.changedReads, 'country reads', r2.reads, 'mock total', big.stats.reads, 'skipped', r2.skipped);
  assert.equal(r2.changedReads, CHANGED_LIMIT);
  assert.ok(r2.reads <= RUN_BUDGET + 10);
  assert.ok(big.stats.reads <= CHANGED_LIMIT + RUN_BUDGET + 20);
});
