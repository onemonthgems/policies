'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { mockDb } = require('./mockdb');
const { buildRanking, sameContent, playerId } = require('./ranking');
const { BOTS, LEGACY_COUNT, botBoards, botsEnabled, stageValue, endlessValue, endlessScoreValue, levelValue, stageTotalAfter } = require('./bots');

const day = (n) => new Date(Date.UTC(2026, 11, 6 + n, 13, 0, 0));
const real = (id, stage, endless, d = 1) => ({
  id, data: { name: id, country: 'KR', stage, endless, v: 1, updatedAt: new Date(2027, 0, d) },
});

test('bot identities are stable, distinct and well-formed', () => {
  assert.equal(BOTS.length, 100);
  assert.equal(LEGACY_COUNT, 40);
  assert.equal(new Set(BOTS.map((b) => b.id)).size, 100);
  assert.equal(new Set(BOTS.map((b) => b.name)).size, 100);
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
    let pl = 0, pc = 0, ps = 0, pe = 0;
    for (let d = 0; d <= 70; d++) {
      const l = levelValue(bot, d), c = endlessScoreValue(bot, d);
      assert.ok(l >= pl && c >= pc && l >= 10 && c > 0);
      pl = l; pc = c;
      if (bot.n >= LEGACY_COUNT) continue;
      const s = stageValue(bot, d), e = endlessValue(bot, d);
      assert.ok(s >= ps && e >= pe && s > 0 && e > 0);
      ps = s; pe = e;
    }
    assert.equal(levelValue(bot, 60), levelValue(bot, 400));
    assert.equal(endlessScoreValue(bot, 60), endlessScoreValue(bot, 400));
    if (bot.n >= LEGACY_COUNT) continue;
    assert.equal(stageValue(bot, 60), stageValue(bot, 400));
    assert.equal(endlessValue(bot, 60), endlessValue(bot, 400));
  }
  assert.deepEqual(botBoards(day(-10)), botBoards(day(0)));
  assert.notDeepEqual(botBoards(day(0)), botBoards(day(1)));
});

test('100 bots on the level boards: every level >= 10 at all dates, the 100th exactly 10, listed in stage order', () => {
  for (const d of [0, 1, 7, 20, 45, 100, 400]) {
    const { level } = botBoards(day(d));
    assert.equal(level.length, 100);
    assert.equal(new Set(level.map((b) => b.id)).size, 100);
    assert.ok(level.every((b) => Number.isInteger(b.value) && b.value >= 10), 'min level at day ' + d);
    assert.equal(level[99].value, 10);
    for (let i = 1; i < 100; i++) assert.ok(level[i - 1].value >= level[i].value, `non-increasing at ${i}, day ${d}`);
  }
  assert.deepEqual(botBoards(day(5)).level, botBoards(new Date(day(5).getTime() + 3600e3)).level);
});

test('v3 endless bots: contract encoding (score digits, level digits, bounds) and max < 2^53', () => {
  for (const d of [0, 30, 100]) {
    const { endlessScore } = botBoards(day(d));
    assert.equal(endlessScore.length, 100);
    endlessScore.forEach((b, i) => {
      assert.ok(Number.isSafeInteger(b.value) && b.value > 0 && b.value <= 9000000000000444);
      assert.ok([Math.floor(b.value / 100) % 10, Math.floor(b.value / 10) % 10, b.value % 10].every((x) => x <= 4));
      assert.equal(Math.floor(b.value / 1000) % 100, 0, 'whole points: centi part is a multiple of 100');
      if (i) assert.ok(endlessScore[i - 1].value >= b.value);
    });
  }
  // Levels 2/1/0 at the plateau: PUZZLE[2] + PINBALL[1] + PRESSURE[0] from the contract table (the three are added).
  const bot = BOTS.find((b) => b.levels.join('') === '210');
  const exact = { ...bot, rawCap: 1000, rawStart: 1000 };
  assert.equal(521 * 100000, Math.floor(endlessScoreValue({ ...exact, levels: [0, 0, 0] }, 400) / 100000) * 100000, '1000 x (0.15 + 0.1725 + 0.198375) = 520.875 -> 521');
  const d = 400;
  const raw = Math.floor((bot.rawCap) / 5) * 5;
  const expected = Math.ceil(raw * (0.865536 + 0.365607 + 0.198375)) * 100000 + 210;
  assert.equal(endlessScoreValue(bot, d), expected);
});

test('best bot ~ stage 55; a player at stage 10-15 is inside the top 20', async () => {
  const plateau = botBoards(day(100));
  const best = Math.max(...plateau.stage.map((b) => b.value));
  assert.ok(best >= stageTotalAfter(55) && best < stageTotalAfter(55) + 1100);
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

test('bot scores look organic: raw multiples of 5, unique stage values, no tidy cup multiples', () => {
  for (const d of [0, 1, 7, 33, 100]) {
    const { stage, endless } = botBoards(day(d));
    assert.equal(new Set(stage.map((b) => b.value)).size, 40);
    for (const b of endless) assert.equal((Math.floor((b.value % 1e13) / 1000)) % 5, 0);
    for (const b of stage) assert.equal(b.value % 5, 0);
  }
  assert.ok(BOTS.every((b) => b.stageOffset > 0 && b.stageOffset < 1100 && b.stageOffset % 5 === 0));
});

test('bots off: switch honored and output equals real-only', async () => {
  assert.equal(botsEnabled({}, { bots: true }), true);
  assert.equal(botsEnabled({ RANKING_BOTS: '1' }, { bots: false }), true);
  assert.equal(botsEnabled({ RANKING_BOTS: '0' }, { bots: true }), false);
  assert.equal(botsEnabled({}, { bots: false }), false);
  assert.equal(botsEnabled({ RANKING_BOTS: '' }, { bots: false }), false);
  assert.equal(botsEnabled({}), require('./config.json').bots !== false);
  const docs = [real('a', 7, 0)];
  const out = await buildRanking(mockDb(docs), day(0), null);
  assert.equal(out.stage.total, 1);
  assert.deepEqual(out.endless, { total: 0, top: [], dist: [] });
});

test('bots add no Firestore reads (3 real players)', async () => {
  const docs = [real('a', 5000, 4e13 + 3000 * 1000), real('b', 900, 1e13 + 800 * 1000), real('c', 40, 500 * 1000)];
  const dbWith = mockDb(docs), dbWithout = mockDb(docs);
  await buildRanking(dbWith, day(0), botBoards(day(0)));
  await buildRanking(dbWithout, day(0), null);
  console.log('reads with bots', dbWith.stats.reads, 'counts', dbWith.stats.counts, '| without', dbWithout.stats.reads, dbWithout.stats.counts);
  assert.equal(dbWith.stats.counts, 0);
  assert.equal(dbWith.stats.reads, dbWithout.stats.reads);
  assert.equal(dbWith.stats.reads, 6); // 3 real docs per board, nothing else
});

test('bots add no count queries with a full top-20 of real players', async () => {
  const docs = [];
  for (let i = 1; i <= 60; i++) docs.push(real('r' + i, i * 3000, (i % 3) * 1e13 + i * 1000 * 100, 1 + (i % 28)));
  const dbWith = mockDb(docs), dbWithout = mockDb(docs);
  await buildRanking(dbWith, day(0), botBoards(day(0)));
  await buildRanking(dbWithout, day(0), null);
  assert.ok(dbWith.stats.counts <= dbWithout.stats.counts + 4, `${dbWith.stats.counts} vs ${dbWithout.stats.counts}`);
  assert.ok(dbWith.stats.reads <= 2 * 521);
});

// Client RankBoard.TopPercent (RankFeed.cs:19-26)
function topPercent(board, value) {
  if (board.total <= 0) return 0;
  let count = board.total;
  for (const [th, c] of board.dist) if (th <= value) { count = c; break; }
  return Math.max(1, Math.min(100, Math.ceil((Math.min(count, board.total) * 100) / board.total)));
}

async function percentErrors(field, values, d) {
  const docs = values.map((v, i) => real('x' + i, field === 'stage' ? v : 0, field === 'endless' ? v : 0, 1 + (i % 28)));
  const bots = botBoards(day(d));
  const out = await buildRanking(mockDb(docs), day(d), bots);
  const all = [...values, ...bots[field].map((b) => b.value)];
  const v20 = out[field].top[19].value; // players inside the top 20 are shown by rank, not by percent
  let worst = 0;
  for (const v of values.filter((x) => x < v20)) {
    const truth = Math.max(1, Math.ceil((all.filter((x) => x >= v).length * 100) / all.length));
    worst = Math.max(worst, Math.abs(topPercent(out[field], v) - truth));
  }
  return worst;
}

test('TopPercent stays within a few points for low-tier / low-stage real players', async () => {
  const lin = (n, a, b) => Array.from({ length: n }, (_, i) => Math.round(a + ((b - a) * i) / (n - 1)));
  const report = {};
  for (const d of [0, 20, 100]) {
    // stage: 25 players below every bot, and 10 beginners with 1..10 cleared stages
    report['stage25@' + d] = await percentErrors('stage', lin(25, 120, 8500).map((v) => v - (v % 5) + 5), d);
    report['stage10@' + d] = await percentErrors('stage', Array.from({ length: 10 }, (_, i) => stageTotalAfter(i + 1) + 5), d);
    // endless: Newbie·Newbie·Newbie (tier 0) players, mixed raw, some beating every tier-0 bot
    report['endlessN@' + d] = await percentErrors('endless', lin(10, 500, 9000).map((r) => r * 1000), d);
    report['endlessLow@' + d] = await percentErrors('endless', lin(25, 200, 4000).map((r) => r * 1000 + 11), d);
    // endless: mid-tier players
    report['endlessMid@' + d] = await percentErrors('endless', lin(10, 1500, 9000).map((r) => 2e13 + r * 1000 + 111), d);
  }
  console.log('TopPercent max abs error (points):', JSON.stringify(report));
  for (const [k, w] of Object.entries(report)) assert.ok(w <= 6, `${k}: ${w}`);
});

test('feed changes only daily: hourly runs identical, next day differs', async () => {
  const db = mockDb([real('a', 12345, 0)]);
  const at = (d, h) => new Date(day(d).getTime() + (h - 13) * 3600e3);
  const run = (d, h) => buildRanking(db, at(d, h), botBoards(at(d, h)));
  const a = await run(2, 0);
  for (const h of [1, 7, 23]) assert.ok(sameContent(a, await run(2, h)));
  assert.ok(!sameContent(a, await run(3, 0)));
});
