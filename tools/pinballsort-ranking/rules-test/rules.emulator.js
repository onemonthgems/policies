'use strict';
// Firestore rules tests for rank_players on the emulator:  npm install && npm test  (in this folder).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, setDoc, updateDoc, serverTimestamp, Timestamp } = require('firebase/firestore');

// The rules live in the PinballSort server repo: RULES_PATH=<path to firestore.rules> npm test
const RULES_PATH = process.env.RULES_PATH;
if (!RULES_PATH || !fs.existsSync(RULES_PATH)) {
  throw new Error('Set RULES_PATH to the firestore.rules file to test (PinballSort/server/firebase/firestore.rules).');
}
const HOUR = 3600e3;
const enc = 3 * 1e13 + 500 * 1000 + 111; // tier 3, levels 1/1/1 -> consistent

let env;
test.before(async () => {
  const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8089').split(':');
  env = await initializeTestEnvironment({
    projectId: 'demo-pinballsort',
    firestore: { rules: fs.readFileSync(RULES_PATH, 'utf8'), host, port: Number(port) },
  });
});
test.after(() => env.cleanup());
test.beforeEach(() => env.clearFirestore());

const ctx = (uid = 'u1') => env.authenticatedContext(uid, { firebase: { sign_in_provider: 'playgames.google.com' } });
const ref = (uid = 'u1', c = ctx(uid)) => doc(c.firestore(), 'rank_players', uid);
const base = (extra = {}) => ({ name: 'Kim', country: 'KR', stage: 100, endless: enc, v: 1, updatedAt: serverTimestamp(), ...extra });
const T0 = Timestamp.fromMillis(Date.now() - 5 * HOUR);

// Seed a document written in an earlier hour.
async function seed(extra = {}) {
  await env.withSecurityRulesDisabled((c) =>
    setDoc(doc(c.firestore(), 'rank_players', 'u1'), { name: 'Kim', country: 'KR', stage: 100, endless: enc, v: 1, updatedAt: Timestamp.fromMillis(Date.now() - 2 * HOUR), ...extra }),
  );
}
const upd = (fields) => updateDoc(ref(), { updatedAt: serverTimestamp(), ...fields });

test('existing behaviour: 1.0.13 create and update without level', async () => {
  await assertSucceeds(setDoc(ref(), base()));
  await env.clearFirestore();
  await seed();
  await assertSucceeds(upd({ stage: 200 }));
});

test('existing behaviour: still rejected', async () => {
  await assertFails(setDoc(ref('u1', env.unauthenticatedContext()), base()));
  await assertFails(setDoc(ref('u2', ctx('u1')), base()));
  await assertFails(setDoc(ref(), base({ v: 2 })));
  await assertFails(setDoc(ref(), base({ extra: 1 })));
  await assertFails(setDoc(ref(), base({ stage: -1 })));
  await seed();
  await assertFails(upd({ stage: 99 }));
  await assertFails(upd({ endless: enc - 1000 }));
  await assertFails(updateDoc(ref(), { updatedAt: Timestamp.fromMillis(Date.now()), stage: 101 }));
  await env.clearFirestore();
  await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), 'rank_players', 'u1'), { name: 'Kim', country: 'KR', stage: 100, endless: enc, v: 1, updatedAt: Timestamp.now() }));
  await assertFails(upd({ stage: 101 })); // second write in the same server hour
});

test('create: level needs levelAt == request time', async () => {
  await assertSucceeds(setDoc(ref(), base({ level: 7, levelAt: serverTimestamp() })));
});

test('create: level range and type', async () => {
  for (const level of [0, 1, 100000]) {
    await env.clearFirestore();
    await assertSucceeds(setDoc(ref(), base({ level, levelAt: serverTimestamp() })));
  }
  for (const level of [-1, 100001, 1.5, '3', null, true]) {
    await env.clearFirestore();
    await assertFails(setDoc(ref(), base({ level, levelAt: serverTimestamp() })));
  }
});

test('create: levelAt without level, level without levelAt, wrong timestamps are rejected', async () => {
  await assertFails(setDoc(ref(), base({ levelAt: serverTimestamp() })));
  await assertFails(setDoc(ref(), base({ level: 3 })));
  await assertFails(setDoc(ref(), base({ level: 3, levelAt: Timestamp.fromMillis(Date.now() - HOUR) })));
  await assertFails(setDoc(ref(), base({ level: 3, levelAt: Timestamp.fromMillis(Date.now() + HOUR) })));
  await assertFails(setDoc(ref(), base({ level: 3, levelAt: 5 })));
});

test('update: first level on a doc without one stamps levelAt', async () => {
  await seed();
  await assertSucceeds(upd({ level: 4, levelAt: serverTimestamp() }));
});
test('update: first level without a fresh levelAt is rejected', async () => {
  await seed();
  await assertFails(upd({ level: 4 }));
  await assertFails(upd({ level: 4, levelAt: T0 }));
  await assertFails(upd({ level: 4, levelAt: Timestamp.fromMillis(Date.now() + HOUR) }));
});

test('update: a rising level must stamp levelAt with the server time', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertSucceeds(upd({ level: 6, levelAt: serverTimestamp() }));
});
test('update: a rising level keeping the old, an older, a future or no levelAt is rejected', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertFails(upd({ level: 6, levelAt: T0 }));
  await assertFails(upd({ level: 6 }));
  await assertFails(upd({ level: 6, levelAt: Timestamp.fromMillis(T0.toMillis() - 1000) }));
  await assertFails(upd({ level: 6, levelAt: Timestamp.fromMillis(Date.now() + HOUR) }));
});

test('update: unchanged level keeps levelAt through an update mask', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertSucceeds(upd({ stage: 150 }));
  await seed({ level: 5, levelAt: T0 });
  await assertSucceeds(upd({ level: 5, stage: 150 }));
});
test('update: unchanged level may re-stamp levelAt to now but never to another time', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertFails(upd({ level: 5, levelAt: Timestamp.fromMillis(T0.toMillis() - 1000) }));
  await assertFails(upd({ level: 5, levelAt: Timestamp.fromMillis(T0.toMillis() + 1000) }));
  await assertFails(upd({ level: 5, levelAt: Timestamp.fromMillis(Date.now() + HOUR) }));
  await assertSucceeds(upd({ level: 5, levelAt: serverTimestamp() }));
});

test('update: a lower level is rejected', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertFails(upd({ level: 4, levelAt: serverTimestamp() }));
  await assertFails(upd({ level: 4 }));
});

test('update: levelAt cannot be added to or sent without a level', async () => {
  await seed();
  await assertFails(upd({ levelAt: serverTimestamp() }));
  await assertFails(upd({ stage: 150, levelAt: T0 }));
});

test('update: level type and range are checked on updates too', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertFails(upd({ level: 100001, levelAt: serverTimestamp() }));
  await assertFails(upd({ level: 6.5, levelAt: serverTimestamp() }));
  await assertFails(upd({ level: '6', levelAt: serverTimestamp() }));
});

test('a 1.0.13 full overwrite (no level fields) of a 1.0.14 doc is rejected: level cannot be dropped', async () => {
  await seed({ level: 5, levelAt: T0 });
  await assertFails(setDoc(ref(), base({ stage: 150 })));
});

const ES = 123456 * 1000 + 234; // levels 2/3/4

test('endlessScore: optional on create and update, valid range and digits', async () => {
  await assertSucceeds(setDoc(ref(), base({ endlessScore: ES })));
  for (const endlessScore of [0, 444, 9000000000000444]) {
    await env.clearFirestore();
    await assertSucceeds(setDoc(ref(), base({ endlessScore })));
  }
  await env.clearFirestore();
  await seed();
  await assertSucceeds(upd({ endlessScore: ES }));
});

test('endlessScore: bad type, bounds and level digits are rejected', async () => {
  for (const endlessScore of [-1, 5, 50, 500, 9000000000001000, 9000000000000445, 9000000000005444, 1.5, '12', null]) {
    await env.clearFirestore();
    await assertFails(setDoc(ref(), base({ endlessScore })));
  }
});

test('endlessScore: never lowers and cannot be removed once present', async () => {
  await seed({ endlessScore: ES });
  await assertFails(upd({ endlessScore: ES - 1000 }));
  await assertFails(setDoc(ref(), base({ stage: 150 })));
  await assertSucceeds(upd({ stage: 150 }));
  await seed({ endlessScore: ES });
  await assertSucceeds(upd({ endlessScore: ES }));
  await seed({ endlessScore: ES });
  await assertSucceeds(upd({ endlessScore: ES + 1000 }));
});

test('endlessPoints: same range checks, never lowers, cannot be removed once present', async () => {
  await assertSucceeds(setDoc(ref(), base({ endlessPoints: ES })));
  for (const endlessPoints of [-1, 5, 9000000000001000, 9000000000000445, 1.5, '12']) {
    await env.clearFirestore();
    await assertFails(setDoc(ref(), base({ endlessPoints })));
  }
  await env.clearFirestore();
  await seed({ endlessPoints: ES });
  await assertFails(upd({ endlessPoints: ES - 1000 }));
  await assertFails(setDoc(ref(), base({ stage: 150 })));
  await seed({ endlessPoints: ES });
  await assertSucceeds(upd({ endlessPoints: ES + 1000 }));
});

test('a 1.0.18 doc with a large product-multiplier endlessScore accepts a smaller endlessPoints from 1.0.19', async () => {
  const product = 4807757500 * 1000 + 444;
  await seed({ endlessScore: product });
  await assertSucceeds(upd({ endlessScore: product, endlessPoints: 59374100 * 1000 + 444 }));
});

test('payload without level/levelAt (1.0.14 client at level 0) is accepted on create and on update of a doc without level', async () => {
  await assertSucceeds(setDoc(ref(), base()));
  await env.clearFirestore();
  await seed();
  await assertSucceeds(upd({ stage: 150 }));
  await env.clearFirestore();
  await seed();
  await assertSucceeds(setDoc(ref(), base({ stage: 150 })));
});