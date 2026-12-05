'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildRanking, sameContent, playerId } = require('./ranking');

function mockDb(docs) {
  const stats = { reads: 0, counts: 0 };
  function query(filters = [], orders = [], lim = Infinity) {
    const run = () => {
      let r = docs.filter((d) =>
        filters.every(([f, op, v]) => (op === '>' ? d.data[f] > v : d.data[f] >= v)),
      );
      r = r.slice().sort((a, b) => {
        for (const [f, dir] of orders) {
          const x = a.data[f], y = b.data[f];
          if (x !== y) return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
        }
        return 0;
      });
      return r;
    };
    return {
      where: (f, op, v) => query([...filters, [f, op, v]], orders, lim),
      orderBy: (f, dir = 'asc') => query(filters, [...orders, [f, dir]], lim),
      limit: (n) => query(filters, orders, n),
      get: async () => {
        const r = run().slice(0, lim);
        stats.reads += r.length;
        return { empty: r.length === 0, docs: r.map((d) => ({ id: d.id, data: () => d.data })) };
      },
      count: () => ({
        get: async () => {
          const n = run().length;
          stats.counts++;
          stats.reads += Math.ceil(n / 1000) || 1;
          return { data: () => ({ count: n }) };
        },
      }),
    };
  }
  return { stats, collection: (name) => { assert.equal(name, 'rank_players'); return query(); } };
}

const enc = (p, f, r, raw) => (p + f + r) * 1e13 + raw * 1000 + p * 100 + f * 10 + r;

function makeDocs(n) {
  const docs = [];
  for (let i = 0; i < n; i++) {
    docs.push({
      id: 'uid' + i,
      data: {
        name: i === 0 ? '  <b>x</b>' + 'y'.repeat(50) : 'P' + i,
        country: i % 3 ? 'KR' : '',
        stage: i % 10 === 0 ? 0 : 1 + ((i * 7919) % 5000),
        endless: i % 4 === 0 ? 0 : enc(i % 5, (i >> 1) % 5, (i >> 2) % 5, (i * 104729) % 100000),
        v: 1,
        updatedAt: new Date(2025, 0, 1 + (i % 28)),
      },
    });
  }
  return docs;
}

test('shape, ordering, ids, thresholds', async () => {
  const docs = makeDocs(3000);
  const db = mockDb(docs);
  const out = await buildRanking(db, new Date('2025-02-01T00:00:00Z'));
  assert.equal(out.v, 1);
  assert.equal(out.updatedAt, '2025-02-01T00:00:00.000Z');
  for (const [key, field] of [['stage', 'stage'], ['endless', 'endless']]) {
    const b = out[key];
    assert.equal(b.total, docs.filter((d) => d.data[field] > 0).length);
    assert.equal(b.top.length, 20);
    const sorted = docs.filter((d) => d.data[field] > 0).sort(
      (a, c) => c.data[field] - a.data[field] || a.data.updatedAt - c.data.updatedAt,
    );
    b.top.forEach((t, i) => {
      assert.equal(t.id, playerId(sorted[i].id));
      assert.match(t.id, /^[0-9a-f]{12}$/);
      assert.equal(t.value, sorted[i].data[field]);
      assert.ok(t.name.length <= 40 && t.name === t.name.trim());
    });
    assert.ok(b.dist.length >= 2 && b.dist.length <= 30);
    for (let i = 0; i < b.dist.length; i++) {
      const [th, c] = b.dist[i];
      assert.equal(c, docs.filter((d) => d.data[field] >= th).length);
      if (i) assert.ok(b.dist[i - 1][0] > th && b.dist[i - 1][1] <= c);
    }
    assert.equal(b.dist[b.dist.length - 1][1], b.total);
  }
  assert.ok(out.endless.dist.some(([th]) => th % 1e13 === 0), 'tier boundaries present');
  assert.equal(playerId('abc'), 'ba7816bf8f01');
  assert.equal(out.stage.top[0].name.length <= 40, true);
  console.log('reads for 3000 players:', db.stats.reads, 'count queries:', db.stats.counts);
});

test('read cost stays bounded at 100k players', async () => {
  const db = mockDb(makeDocs(100000));
  const out = await buildRanking(db);
  console.log('reads for 100k players:', db.stats.reads);
  assert.ok(db.stats.reads <= 2 * (500 + 21));
  assert.equal(out.stage.dist[out.stage.dist.length - 1][1], out.stage.total);
});

test('names are trimmed by code point; dist consistent with total', async () => {
  const docs = makeDocs(50);
  docs[1].data.name = '😀'.repeat(45);
  docs[1].data.stage = 99999;
  const out = await buildRanking(mockDb(docs));
  const n = out.stage.top[0].name;
  assert.equal(Array.from(n).length, 40);
  assert.ok(!/[\ud800-\udbff]$/.test(n));
  for (const b of [out.stage, out.endless]) {
    assert.ok(b.dist.every(([, c]) => c <= b.total));
    assert.ok(b.dist.every((e, i) => i === 0 || e[1] >= b.dist[i - 1][1]));
  }
});

test('tie goes to earlier updatedAt', async () => {
  const mk = (id, day) => ({ id, data: { name: id, country: '', stage: 5, endless: 0, v: 1, updatedAt: new Date(2025, 0, day) } });
  const out = await buildRanking(mockDb([mk('late', 9), mk('early', 2)]));
  assert.equal(out.stage.top[0].id, playerId('early'));
  assert.deepEqual(out.endless, { total: 0, top: [], dist: [] });
});

test('change detection ignores updatedAt', async () => {
  const db = mockDb(makeDocs(200));
  const a = await buildRanking(db, new Date('2025-01-01T00:00:00Z'));
  const b = await buildRanking(db, new Date('2025-01-01T01:00:00Z'));
  assert.ok(sameContent(a, b));
  b.stage.top[0].value++;
  assert.ok(!sameContent(a, b));
});
