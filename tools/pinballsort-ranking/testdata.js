'use strict';
// Deterministic player set shared by the v1 golden fixture and the v2 tests.
const enc = (p, f, r, raw) => (p + f + r) * 1e13 + raw * 1000 + p * 100 + f * 10 + r;
const COUNTRIES = ['KR', 'US', 'JP', 'DE', 'BR', '', 'KR', 'FR'];
const OLD = new Date('2026-12-01T00:00:00Z');

// `withLevel`: every 5th player is a 1.0.13 player without level/levelAt.
function dataset(n = 3000, withLevel = true) {
  return Array.from({ length: n }, (_, i) => {
    const stage = 100 + ((i * 7919) % 90000);
    const lv = ((i * 3) % 4) + ((i * 11) % 3);
    const data = {
      name: 'P' + i,
      country: COUNTRIES[i % COUNTRIES.length],
      stage,
      endless: enc(lv, (i * 5) % 3, (i * 7) % 2, 100 + ((i * 104729) % 15000)),
      v: 1,
      updatedAt: new Date(OLD.getTime() + i * 1000),
    };
    if (withLevel && i % 5 !== 0) {
      data.level = 1 + Math.floor(stage / 700);
      data.levelAt = new Date(OLD.getTime() + ((i * 31) % 5000) * 1000);
    }
    return { id: 'u' + i, data };
  });
}

module.exports = { dataset, enc, OLD };