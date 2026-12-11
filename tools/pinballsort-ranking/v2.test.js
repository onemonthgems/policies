'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mockDb } = require('./mockdb');
const { buildWorld, buildRanking, buildCountryRanking, v1Enabled, playerId } = require('./ranking');
const { botBoards, BOTS, levelValue, stageTotalAfter, daysSinceEpoch } = require('./bots');
const { dropLegacyDir } = require('./country');
const { dataset, enc, OLD } = require('./testdata');

const NOW = new Date('2026-12-10T05:05:00Z');
const bots = botBoards(NOW);
const at = (s) => new Date(OLD.getTime() + s * 1000);
const doc = (id, level, stage, levelAt, extra = {}) => ({
  id,
  data: { name: id, country: 'KR', stage, endless: enc(1, 1, 1, 500), v: 1, updatedAt: at(9999), ...(level ? { level, levelAt } : {}), ...extra },
});

test('v1 world file is byte-identical to the pre-v2 output', async () => {
  const golden = fs.readFileSync(path.join(__dirname, 'fixtures', 'v1-world-golden.json'), 'utf8').replace(/\r\n/g, '\n');
  const world = await buildWorld(mockDb(dataset(3000)), NOW, bots);
  assert.equal(JSON.stringify(world.v1) + '\n', golden);
  assert.equal(JSON.stringify(await buildRanking(mockDb(dataset(3000)), NOW, bots)) + '\n', golden);
});

test('v2 stage board: level, then score, then earliest levelAt; docs without level only in v1', async () => {
  const docs = [
    doc('A', 10, 500, at(50)),
    doc('B', 10, 500, at(10)),
    doc('C', 10, 900, at(99)),
    doc('D', 11, 1, at(70)),
    doc('F', 10, 500, at(30), { updatedAt: at(99999) }),
    doc('E', 0, 99999),
  ];
  const w = await buildWorld(mockDb(docs), NOW, null);
  assert.deepEqual(w.v2.stage.top.map((t) => t.id), ['D', 'C', 'B', 'F', 'A'].map(playerId));
  assert.deepEqual(w.v2.stage.top.map((t) => t.value), [11, 10, 10, 10, 10]);
  assert.equal(w.v2.stage.total, 5);
  assert.equal(w.v1.stage.total, 6);
  assert.equal(w.v1.stage.top[0].id, playerId('E'));
  assert.ok(w.v2.stage.top.every((t) => t.id !== playerId('E')));
  assert.deepEqual(Object.keys(w.v2), ['v', 'updatedAt', 'stage', 'endless']);
  assert.equal(w.v2.v, 2);
  // TopPercent inputs: thresholds at each distinct top value
  assert.deepEqual(w.v2.stage.dist, [[11, 1], [10, 5]]);
});

test('lists hold up to 50 entries in v2 and 20 in v1; shared endless prefix; reads shared', async () => {
  const meter = { reads: 0 };
  const w = await buildWorld(mockDb(dataset(3000)), NOW, bots, { meter });
  assert.equal(w.v2.stage.top.length, 50);
  assert.equal(w.v2.endless.top.length, 50);
  assert.equal(w.v1.stage.top.length, 20);
  assert.deepEqual(w.v2.endless.top.slice(0, 20), w.v1.endless.top);
  const m1 = { reads: 0 };
  const m2 = { reads: 0 };
  await buildWorld(mockDb(dataset(3000)), NOW, bots, { v2: false, meter: m1 });
  await buildWorld(mockDb(dataset(3000)), NOW, bots, { v1: false, meter: m2 });
  assert.ok(meter.reads < m1.reads + m2.reads, `shared endless queries: ${meter.reads} < ${m1.reads} + ${m2.reads}`);
  // top-50 query is the only extra for v2 endless: v1-only run + v2 level board + 30 more top docs + a few counts
  assert.ok(meter.reads - m1.reads < m2.reads, 'v2 adds less than a full separate run');
  console.log('world reads (3000 players): v1+v2', meter.reads, 'v1 only', m1.reads, 'v2 only', m2.reads);
});

test('bot levels: consistent with the score model, inside the 81-stage table, deterministic', () => {
  for (const day of [0, 1, 10, 30, 60, 120]) {
    const now = new Date(Date.UTC(2026, 11, 6) + day * 86400000);
    const b = botBoards(now);
    assert.equal(b.level.length, BOTS.length);
    const yesterday = new Map(botBoards(new Date(now.getTime() - 86400000)).level.map((l) => [l.id, l.value]));
    b.level.forEach((l) => {
      const bot = BOTS.find((x) => x.id === l.id);
      assert.ok(Number.isInteger(l.value) && l.value >= 10 && l.value <= 81);
      assert.equal(stageTotalAfter(l.value) + bot.stageOffset, l.score);
      assert.ok(l.at >= Date.UTC(2026, 11, 6) && l.at <= now.getTime() && l.at % 86400000 === 0);
      assert.equal(levelValue(bot, daysSinceEpoch(new Date(l.at))), l.value, 'levelAt is the day that level was reached');
      if (day > 0) assert.ok(l.value >= yesterday.get(l.id));
    });
  }
  assert.deepEqual(botBoards(NOW).level, botBoards(NOW).level);
});

test('bots join the v2 boards in their country; zero-real-player samples', async () => {
  const w = await buildWorld(mockDb([]), NOW, bots);
  assert.equal(w.v2.stage.total, bots.level.length);
  assert.equal(w.v2.stage.top.length, 50);
  assert.ok(w.v2.stage.top.every((t, i, a) => i === 0 || a[i - 1].value >= t.value));
  const kr = await buildCountryRanking(mockDb([]), 'KR', NOW, bots);
  assert.deepEqual(Object.keys(kr), ['v', 'updatedAt', 'country', 'stage', 'endless']);
  assert.equal(kr.v, 2);
  assert.equal(kr.stage.total, bots.level.filter((b) => b.country === 'KR').length);
  assert.ok(kr.stage.top.every((t) => t.country === 'KR'));
  console.log('v2 world sample:', JSON.stringify(w.v2).slice(0, 700));
  console.log('v2 KR sample:', JSON.stringify(kr));
});

test('a real player ties a bot on level and score: earlier levelAt wins, real wins an exact tie', async () => {
  const bot = bots.level.find((b) => b.country === 'KR');
  const real = (id, levelAt) => doc(id, bot.value, bot.score, levelAt);
  const early = await buildCountryRanking(mockDb([real('R', new Date(bot.at - 1000))]), 'KR', NOW, { ...bots, level: [bot] });
  assert.equal(early.stage.top[0].id, playerId('R'));
  const late = await buildCountryRanking(mockDb([real('R', new Date(bot.at + 1000))]), 'KR', NOW, { ...bots, level: [bot] });
  assert.equal(late.stage.top[0].id, bot.id);
  const exact = await buildCountryRanking(mockDb([real('R', new Date(bot.at))]), 'KR', NOW, { ...bots, level: [bot] });
  assert.equal(exact.stage.top[0].id, playerId('R'));
});

test('v1 switch and legacy country dir removal', () => {
  assert.equal(v1Enabled({}, { v1: true }), true);
  assert.equal(v1Enabled({}, { v1: false }), false);
  assert.equal(v1Enabled({ RANKING_V1: '1' }, { v1: false }), true);
  assert.equal(v1Enabled({ RANKING_V1: '0' }, {}), false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leg-'));
  const v2 = path.join(root, 'v2country');
  const legacy = path.join(root, 'country');
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'KR.json'), '{}');
  dropLegacyDir(v2, legacy);
  assert.ok(fs.existsSync(legacy), 'kept until v2 country files exist');
  fs.mkdirSync(v2);
  fs.writeFileSync(path.join(v2, 'KR.json'), '{}');
  dropLegacyDir(v2, legacy);
  assert.ok(!fs.existsSync(legacy));
});
test('v2 failure leaves v1 intact and is returned, not thrown', async () => {
  const inner = mockDb(dataset(500));
  const db = {
    collection: (n) => {
      const c = inner.collection(n);
      return { ...c, where: (f, ...a) => { if (f === 'level') throw new Error('boom'); return c.where(f, ...a); } };
    },
  };
  const w = await buildWorld(db, NOW, bots);
  assert.equal(w.v2, null);
  assert.match(w.v2Error.message, /boom/);
  const ok = await buildWorld(mockDb(dataset(500)), NOW, bots, { v2: false });
  assert.equal(JSON.stringify(w.v1), JSON.stringify(ok.v1));
});

test('v1 output does not depend on v2 sharing the endless counts; v2 reuses them', async () => {
  const { players } = require('./simulate');
  const docs = players(20000);
  const both = { reads: 0 };
  const only1 = { reads: 0 };
  const w = await buildWorld(mockDb(docs), NOW, bots, { meter: both });
  const o = await buildWorld(mockDb(docs), NOW, bots, { v2: false, meter: only1 });
  assert.equal(JSON.stringify(w.v1), JSON.stringify(o.v1));
  // Endless billing is one budget: v2 adds its level board and top-50 query, not another 500.
  const v2Only = { reads: 0 };
  await buildWorld(mockDb(docs), NOW, bots, { v1: false, meter: v2Only });
  assert.ok(both.reads <= only1.reads + v2Only.reads - 40, `${both.reads} shared vs ${only1.reads}+${v2Only.reads}`);
});

for (const n of [60000, 150000]) {
  test(`v2 level dist keeps thresholds below the top 15 levels at ${n} players`, async () => {
    const { players } = require('./simulate');
    const db = mockDb(players(n));
    const meter = { reads: 0 };
    const w = await buildWorld(db, NOW, bots, { v1: false, meter });
    const prev = await buildWorld(db, NOW, bots, { v1: false, prev: w.v2 });
    const d = prev.v2.stage.dist;
    assert.ok(d.length >= 5, `level dist has ${d.length} entries`);
    assert.ok(d.filter(([t]) => t > 3 && t <= 32).length >= 1, 'mid-level thresholds exist: ' + d.map(([t]) => t));
    for (let i = 1; i < d.length; i++) assert.ok(d[i - 1][0] > d[i][0] && d[i - 1][1] <= d[i][1]);
    assert.ok(meter.reads < 1300, `world v2 reads ${meter.reads}`);
  });
}
