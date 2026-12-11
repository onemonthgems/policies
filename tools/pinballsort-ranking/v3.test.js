'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mockDb } = require('./mockdb');
const { buildWorld, buildCountryRankings, playerId } = require('./ranking');
const { botBoards } = require('./bots');
const { runCountryPass } = require('./country');
const { dataset, enc, OLD } = require('./testdata');
const { run: runDelete, findLowLevel } = require('./delete-low-level-players');

const NOW = new Date('2026-12-10T05:05:00Z');
const bots = botBoards(NOW);
const at = (s) => new Date(OLD.getTime() + s * 1000);
const score = (centi, p, b, r) => centi * 1000 + p * 100 + b * 10 + r;
const player = (id, level, extra = {}) => ({
  id,
  data: {
    name: id, country: 'KR', stage: 100, endless: enc(1, 1, 1, 500), v: 1, updatedAt: at(9999),
    ...(level ? { level, levelAt: at(5) } : {}), ...extra,
  },
});

test('players below level 10 or without a level are absent from the v2 and v3 stage boards', async () => {
  const docs = [player('hi', 12), player('ten', 10), player('nine', 9, { stage: 99999 }), player('none', 0, { stage: 99999 })];
  const w = await buildWorld(mockDb(docs), NOW, null);
  for (const f of [w.v2, w.v3]) {
    assert.deepEqual(f.stage.top.map((t) => t.id), ['hi', 'ten'].map(playerId));
    assert.equal(f.stage.total, 2);
    assert.deepEqual(f.stage.dist, [[12, 1], [10, 2]]);
  }
  assert.equal(w.v1.stage.total, 4, 'v1 is unchanged');
  const c = await buildCountryRankings(mockDb(docs), 'KR', NOW, { level: [] }, { v3: true });
  for (const f of [c.v2, c.v3]) assert.deepEqual(f.stage.top.map((t) => t.id), ['hi', 'ten'].map(playerId));
});

test('v3 world file: v=3, up to 100 per board, stage values are levels', async () => {
  const w = await buildWorld(mockDb(dataset(3000)), NOW, bots);
  assert.equal(w.v3.v, 3);
  assert.deepEqual(Object.keys(w.v3), ['v', 'updatedAt', 'stage', 'endless']);
  assert.equal(w.v3.stage.top.length, 100);
  assert.equal(w.v2.stage.top.length, 50);
  assert.deepEqual(w.v3.stage.top.slice(0, 50), w.v2.stage.top);
  assert.ok(w.v3.stage.top.every((t, i, a) => t.value >= 10 && (!i || a[i - 1].value >= t.value)));
  assert.ok(w.v3.stage.dist.every(([t], i, a) => t >= 10 && (!i || a[i - 1][0] > t)));
});

test('v3 endless: ranked by endlessScore; a higher tier with a lower score ranks below', async () => {
  const tiered = player('tier4', 10, { endless: enc(2, 1, 1, 100), endlessPoints: score(500, 2, 1, 1) });
  const strong = player('lowTier', 10, { endless: enc(0, 0, 0, 9000), endlessPoints: score(90000, 0, 0, 0) });
  const oldApp = player('oldApp', 10, { endless: enc(4, 4, 4, 15000) });
  const productApp = player('app1018', 10, { endless: enc(4, 4, 4, 12575), endlessScore: score(4807757500, 4, 4, 4) }); // 1.0.18 product-multiplier field
  const w = await buildWorld(mockDb([tiered, strong, oldApp, productApp]), NOW, null);
  assert.deepEqual(w.v3.endless.top.map((t) => t.id), ['lowTier', 'tier4'].map(playerId));
  assert.deepEqual(w.v3.endless.top.map((t) => t.value), [score(90000, 0, 0, 0), score(500, 2, 1, 1)]);
  assert.equal(w.v3.endless.total, 2);
  assert.deepEqual(w.v2.endless.top.map((t) => t.id)[0], playerId('oldApp'), 'v2 keeps the tier-first order');
});

test('v3 endless dist: plain score range thresholds, monotone, last entry is the total', async () => {
  const docs = Array.from({ length: 300 }, (_, i) => player('e' + i, 10, { endlessPoints: score(100 + i * i * 37, i % 5, 0, 1) }));
  const w = await buildWorld(mockDb(docs), NOW, bots);
  const { dist, total, top } = w.v3.endless;
  assert.equal(top.length, 100);
  assert.equal(total, 400);
  assert.equal(dist[dist.length - 1][1], total);
  for (let i = 1; i < dist.length; i++) assert.ok(dist[i - 1][0] > dist[i][0] && dist[i - 1][1] <= dist[i][1]);
  assert.ok(dist.length > 20);
});

test('v3 boards with zero real players hold the 100 bots; the lowest bot is level 10', async () => {
  const w = await buildWorld(mockDb([]), NOW, bots);
  assert.equal(w.v3.stage.total, 100);
  assert.equal(w.v3.stage.top.length, 100);
  assert.equal(w.v3.stage.top[99].value, 10);
  assert.equal(w.v3.endless.total, 100);
  assert.equal(w.v3.endless.top.length, 100);
  assert.equal(w.v2.endless.total, 40, 'v2 endless keeps the old bots');
});

test('a v3 failure is returned, not thrown, and leaves v1 and v2 intact', async () => {
  const inner = mockDb(dataset(300));
  const db = {
    collection: (n) => {
      const c = inner.collection(n);
      return { ...c, where: (f, ...a) => { if (f === 'endlessPoints') throw new Error('boom3'); return c.where(f, ...a); } };
    },
  };
  const w = await buildWorld(db, NOW, bots);
  assert.equal(w.v3, null);
  assert.match(w.v3Error.message, /boom3/);
  assert.ok(w.v1 && w.v2);
});

test('country pass writes v2 and v3 files; v3 lists up to 100 and only level >= 10', async () => {
  const docs = Array.from({ length: 130 }, (_, i) => ({
    ...player('k' + i, i < 120 ? 10 + (i % 40) : 3, { stage: 100 + i, updatedAt: new Date(NOW.getTime() - 60e3) }),
  }));
  docs.forEach((d, i) => { if (i % 2) d.data.endlessPoints = score(100 + i, 1, 1, 1); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3c-'));
  const dir = path.join(root, 'v2'), dir3 = path.join(root, 'v3');
  const r = await runCountryPass(mockDb(docs), { dir, dir3, now: NOW, bots: { stage: [], level: [], endless: [], endlessScore: [] }, daily: false, budget: 1000 });
  assert.deepEqual(r.written, ['KR']);
  const v2 = JSON.parse(fs.readFileSync(path.join(dir, 'KR.json'), 'utf8'));
  const v3 = JSON.parse(fs.readFileSync(path.join(dir3, 'KR.json'), 'utf8'));
  assert.equal(v2.v, 2);
  assert.equal(v3.v, 3);
  assert.equal(v2.stage.top.length, 50);
  assert.equal(v3.stage.top.length, 100);
  assert.equal(v3.stage.total, 120);
  assert.equal(v3.endless.total, 65);
  assert.ok(v3.stage.top.every((t) => t.value >= 10));
  assert.ok(v3.endless.top.every((t, i, a) => !i || a[i - 1].value >= t.value));
});

test('country v3 file lists the country bots', async () => {
  const c = await buildCountryRankings(mockDb([]), 'KR', NOW, bots, { v3: true });
  const krLevel = bots.level.filter((b) => b.country === 'KR');
  const krScore = bots.endlessScore.filter((b) => b.country === 'KR');
  assert.equal(c.v3.stage.total, krLevel.length);
  assert.equal(c.v3.endless.total, krScore.length);
  assert.ok(krScore.length > bots.endless.filter((b) => b.country === 'KR').length);
  assert.equal(c.v2.endless.total, bots.endless.filter((b) => b.country === 'KR').length);
});

test('admin delete script: dry run by default lists level-less and level < 10 docs and deletes nothing', async () => {
  const docs = [
    { id: 'a', data: { name: 'A', country: 'KR', level: 12 } },
    { id: 'b', data: { name: 'B', country: 'KR', level: 9 } },
    { id: 'c', data: { name: 'C', country: 'US' } },
    { id: 'd', data: { name: 'D', country: 'JP', level: 10 } },
  ];
  const deleted = [];
  let changedAfterScan = false;
  const db = {
    collection: () => ({
      select: () => ({ get: async () => ({ docs: docs.map((d) => ({ id: d.id, updateTime: 'T-' + d.id, data: () => d.data })) }) }),
      doc: (id) => id,
    }),
    bulkWriter: () => ({
      delete: (id, pre) => {
        assert.equal(pre.lastUpdateTime, 'T-' + id);
        if (id === 'c' && changedAfterScan) return Promise.reject(new Error('FAILED_PRECONDITION'));
        deleted.push(id);
        return Promise.resolve();
      },
      close: async () => {},
    }),
  };
  const lines = [];
  assert.deepEqual((await findLowLevel(db)).map((t) => t.id), ['b', 'c']);
  await runDelete(db, { log: (l) => lines.push(l) });
  assert.deepEqual(deleted, []);
  assert.equal(lines.length, 3);
  assert.match(lines[2], /dry run: 2 doc/);
  await runDelete(db, { dryRun: false, log: () => {} });
  assert.deepEqual(deleted, ['b', 'c']);
  deleted.length = 0;
  changedAfterScan = true;
  const kept = [];
  const left = await runDelete(db, { dryRun: false, log: (l) => kept.push(l) });
  assert.deepEqual(deleted, ['b']);
  assert.deepEqual(left.map((t) => t.id), ['b']);
  assert.ok(kept.some((l) => l.startsWith('kept c')));
});
test('default hourly budget: several changed small countries are all written, none deferred', async () => {
  const ccs = ['BR', 'DE', 'FR', 'JP', 'KR', 'US'];
  const docs = ccs.flatMap((cc) =>
    Array.from({ length: 5 }, (_, i) => player(cc + i, 10 + i, { country: cc, endlessPoints: score(100 + i, 0, 0, 0), updatedAt: new Date(NOW.getTime() - 60e3) })),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3d-'));
  const opts = { dir: path.join(root, 'v2'), dir3: path.join(root, 'v3'), now: NOW, bots: { stage: [], level: [], endless: [], endlessScore: [] }, daily: false };
  const first = await runCountryPass(mockDb(docs), { ...opts, daily: true });
  assert.deepEqual(first.written.sort(), ccs);
  docs.forEach((d) => { d.data.name += '!'; d.data.updatedAt = new Date(NOW.getTime() - 30e3); });
  const r = await runCountryPass(mockDb(docs), opts);
  assert.deepEqual(r.written.sort(), ccs);
  assert.deepEqual(r.skipped, []);
});

test('empty v3 folder next to existing v2 files: an hourly run without changes creates the v3 country files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3f-'));
  const dir = path.join(root, 'v2'), dir3 = path.join(root, 'v3');
  const docs = [player('kr', 12, { endlessPoints: score(4807757500, 4, 4, 4), updatedAt: OLD }), player('jp', 11, { country: 'JP', updatedAt: OLD })];
  await runCountryPass(mockDb(docs), { dir, now: NOW, bots, daily: true });
  assert.ok(fs.existsSync(path.join(dir, 'KR.json')) && !fs.existsSync(dir3));
  const r = await runCountryPass(mockDb(docs), { dir, dir3, now: NOW, bots, daily: false, budget: 100000 });
  assert.deepEqual(r.skipped, []);
  const expected = new Set(['KR', 'JP', ...bots.level.map((b) => b.country), ...bots.endlessScore.map((b) => b.country)]);
  assert.deepEqual(fs.readdirSync(dir3).map((f) => f.slice(0, 2)).sort(), [...expected].sort());
  const kr = JSON.parse(fs.readFileSync(path.join(dir3, 'KR.json'), 'utf8'));
  assert.equal(kr.endless.top[0].id, playerId('kr'));
});

test('a v3 country file removed with its country is reported in removed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'v3e-'));
  const dir = path.join(root, 'v2'), dir3 = path.join(root, 'v3');
  fs.mkdirSync(dir3, { recursive: true });
  fs.writeFileSync(path.join(dir3, 'ZZ.json'), '{"v":3}\n');
  const r = await runCountryPass(mockDb([]), { dir, dir3, now: NOW, bots: { stage: [], level: [], endless: [], endlessScore: [] }, daily: true });
  assert.deepEqual(r.removed, ['ZZ']);
  assert.ok(!fs.existsSync(path.join(dir3, 'ZZ.json')));
});