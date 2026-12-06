'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { mockDb } = require('./mockdb');
const { buildRanking, sameContent, playerId } = require('./ranking');
const { BOTS, botBoards, botsEnabled, stageValue, endlessValue, stageTotalAfter } = require('./bots');

const day = (n) => new Date(Date.UTC(2026, 11, 6 + n, 13, 0, 0));
const real = (id, stage, endless, d = 1) => ({
  id, data: { name: id, country: 'KR', stage, endless, v: 1, updatedAt: new Date(2027, 0, d) },
});

test('bot identities are stable, distinct and well-formed', () => {
  assert.equal(BOTS.length, 40);
  assert.equal(new Set(BOTS.map((b) => b.id)).size, 40);
  assert.equal(new Set(BOTS.map((b) => b.name)).size, 40);
  BOTS.forEach((b, n) => {
    assert.match(b.id, /^[0-9a-f]{12}$/);
    assert.match(b.country, /^[A-Z]{2}$/);
    const len = Array.from(b.name).length;
    assert.ok(len >= 3 && len <= 16, b.name);
    assert.ok(!/bot|\bai\b/i.test(b.name), b.name);
    assert.equal(b.id, require('node:crypto').createHash('sha256').update('pinballsort-bot:' + n).digest('hex').slice(0, 12));
  });
  assert.equal(BOTS[0].id, botBoards(day(0)).stage[0].id);
});

test('values are deterministic per date, non-decreasing and plateau', () => {
  assert.deepEqual(botBoards(day(5)), botBoards(new Date(day(5).getTime() + 3 * 3600e3)));
  for (const bot of BOTS) {
    let ps = 0, pe = 0;
    for (let d = 0; d <= 70; d++) {
      const s = stageValue(bot, d), e = endlessValue(bot, d);
      assert.ok(s >= ps && e >= pe && s > 0 && e > 0);
      ps = s; pe = e;
    }
    assert.equal(stageValue(bot, 60), stageValue(bot, 400));
    assert.equal(endlessValue(bot, 60), endlessValue(bot, 400));
  }
  assert.deepEqual(botBoards(day(-10)), botBoards(day(0)));
  assert.notDeepEqual(botBoards(day(0)), botBoards(day(1)));
});

test('best bot ~ stage 55; a player at stage 10-15 is inside the top 20', async () => {
  const plateau = botBoards(day(100));
  const best = Math.max(...plateau.stage.map((b) => b.value));
  assert.equal(best, stageTotalAfter(55));
  for (const n of [10, 12, 15]) {
    const out = await buildRanking(mockDb([real('p', stageTotalAfter(n), 0)]), day(100), plateau);
    assert.ok(out.stage.top.some((t) => t.id === playerId('p')), 'cleared ' + n);
  }
});

test('schema unchanged; total and dist include bots', async () => {
  const docs = [real('a', 500000, 3e13 + 5000 * 1000 + 111), real('b', 0, 0)];
  const out = await buildRanking(mockDb(docs), day(3), botBoards(day(3)));
  assert.deepEqual(Object.keys(out), ['v', 'updatedAt', 'stage', 'endless']);
  for (const [k, n] of [['stage', 1], ['endless', 1]]) {
    const b = out[k];
    assert.deepEqual(Object.keys(b), ['total', 'top', 'dist']);
    assert.equal(b.total, 40 + n);
    assert.equal(b.top.length, 20);
    b.top.forEach((t) => {
      assert.deepEqual(Object.keys(t), ['id', 'name', 'country', 'value']);
      assert.match(t.id, /^[0-9a-f]{12}$/);
    });
    assert.ok(b.top.every((t, i) => !i || b.top[i - 1].value >= t.value));
    assert.equal(b.dist[b.dist.length - 1][1], b.total);
    for (let i = 1; i < b.dist.length; i++) {
      assert.ok(b.dist[i - 1][0] > b.dist[i][0] && b.dist[i - 1][1] <= b.dist[i][1]);
    }
    const all = [...b.top];
    for (const [th, c] of b.dist.slice(0, 3)) {
      const bots = botBoards(day(3))[k].filter((x) => x.value >= th).length;
      const reals = docs.filter((d) => d.data[k] >= th).length;
      assert.equal(c, bots + reals);
    }
    assert.ok(all.length);
  }
});

test('works with zero real players', async () => {
  const out = await buildRanking(mockDb([]), day(0), botBoards(day(0)));
  assert.equal(out.stage.total, 40);
  assert.equal(out.endless.total, 40);
  assert.equal(out.stage.top.length, 20);
});

test('real player outranks a bot on equal value', async () => {
  const bots = botBoards(day(100));
  const tie = bots.stage[0].value;
  const out = await buildRanking(mockDb([real('p', tie, 0, 28)]), day(100), bots);
  const i = out.stage.top.findIndex((t) => t.id === playerId('p'));
  assert.ok(i >= 0 && out.stage.top[i + 1] && out.stage.top[i + 1].value <= tie);
  assert.ok(out.stage.top.slice(0, i).every((t) => t.value > tie));
});

test('bots off: switch honored and output equals real-only', async () => {
  assert.equal(botsEnabled({}), true);
  assert.equal(botsEnabled({ RANKING_BOTS: '1' }), true);
  assert.equal(botsEnabled({ RANKING_BOTS: '0' }), false);
  const docs = [real('a', 7, 0)];
  const out = await buildRanking(mockDb(docs), day(0), null);
  assert.equal(out.stage.total, 1);
  assert.deepEqual(out.endless, { total: 0, top: [], dist: [] });
});

test('feed changes only daily: hourly runs identical, next day differs', async () => {
  const db = mockDb([real('a', 12345, 0)]);
  const at = (d, h) => new Date(day(d).getTime() + (h - 13) * 3600e3);
  const run = (d, h) => buildRanking(db, at(d, h), botBoards(at(d, h)));
  const a = await run(2, 0);
  for (const h of [1, 7, 23]) assert.ok(sameContent(a, await run(2, h)));
  assert.ok(!sameContent(a, await run(3, 0)));
});
