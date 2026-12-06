'use strict';
const assert = require('node:assert');

function mockDb(docs) {
  const stats = { reads: 0, counts: 0 };
  function query(filters = [], orders = [], lim = Infinity) {
    const run = () => {
      let r = docs.filter((d) =>
        filters.every(([f, op, v]) =>
          op === '>' ? d.data[f] > v : op === '<' ? d.data[f] < v : op === '==' ? d.data[f] === v : d.data[f] >= v,
        ),
      );
      r = r.slice().sort((a, b) => {
        for (const [f, dir] of orders) {
          const x = +a.data[f], y = +b.data[f];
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

module.exports = { mockDb };

