'use strict';
// One-off admin script (not part of the workflow): removes rank_players docs whose level is missing or < MIN_LEVEL.
//   node delete-low-level-players.js                 dry run (default): lists what would be deleted
//   node delete-low-level-players.js --delete        really deletes them
//   --project <id>   Firestore project (default pinballsort)
// Needs application-default credentials with Firestore write access. Scans the whole collection (1 read per doc).
const { MIN_LEVEL } = require('./ranking');

const isLow = (data) => !(Number.isInteger(data.level) && data.level >= MIN_LEVEL);

// Returns the docs that would be deleted: [{ id, level, country, name, updateTime }].
async function findLowLevel(db) {
  const snap = await db.collection('rank_players').select('level', 'country', 'name').get();
  return snap.docs
    .filter((d) => isLow(d.data()))
    .map((d) => ({ id: d.id, level: d.data().level ?? null, country: d.data().country ?? '', name: d.data().name ?? '', updateTime: d.updateTime }));
}

// dryRun (default true) only lists; otherwise deletes through `db.bulkWriter()`.
async function run(db, { dryRun = true, log = console.log } = {}) {
  let targets = await findLowLevel(db);
  for (const t of targets) log(`${dryRun ? 'would delete' : 'delete'} ${t.id} level=${t.level} country=${t.country} name=${JSON.stringify(t.name)}`);
  if (!dryRun && targets.length) {
    const writer = db.bulkWriter();
    // A doc rewritten after the scan (e.g. it reached level 10) fails the precondition and is kept.
    const results = targets.map((t) =>
      writer.delete(db.collection('rank_players').doc(t.id), { lastUpdateTime: t.updateTime }).then(() => true, () => false),
    );
    await writer.close();
    const ok = await Promise.all(results);
    const kept = targets.filter((_, i) => !ok[i]);
    for (const t of kept) log(`kept ${t.id}: changed since the scan or delete failed`);
    targets = targets.filter((_, i) => ok[i]);
  }
  log(`${dryRun ? 'dry run: ' : ''}${targets.length} doc(s) ${dryRun ? 'would be deleted; pass --delete to delete them' : 'deleted'}`);
  return targets;
}

async function main(argv) {
  const dryRun = !argv.includes('--delete');
  const pi = argv.indexOf('--project');
  const projectId = pi >= 0 ? argv[pi + 1] : 'pinballsort';
  const { Firestore } = require('@google-cloud/firestore');
  await run(new Firestore({ projectId }), { dryRun });
}

module.exports = { findLowLevel, run, isLow };
if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}