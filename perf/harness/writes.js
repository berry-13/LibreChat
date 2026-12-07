#!/usr/bin/env node
/**
 * Write amplification of the conversation indexes, measured on a clone so the seeded
 * collection (and every benchmark's results) stays untouched.
 *
 *   node perf/harness/writes.js --scale 100k [--writes 3000]
 *
 * Copies `conversations` into `perf_writes`, builds the indexes the current schema declares
 * on the clone, then replays the update a chat turn makes (`$set` of updatedAt plus the
 * reply stamp, as `saveConvo` and `stampReplyWithCas` write) against random tagged and
 * untagged rows, and reports p50/p95 per write and the clone's index sizes.
 */
const { performance } = require('perf_hooks');
const { MAIN_USER_ID, dbUri, parseArgs, percentile, createRandom } = require('./common');

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const writes = Number(args.writes ?? 3000);
  const mongoose = require('mongoose');
  const { createModels } = require('@librechat/data-schemas');
  mongoose.set('autoIndex', false);
  await mongoose.connect(dbUri(scale), { autoIndex: false });
  createModels(mongoose);
  const db = mongoose.connection.db;
  const source = mongoose.models.Conversation;

  await db
    .collection('perf_writes')
    .drop()
    .catch(() => undefined);
  await source.aggregate([{ $match: {} }, { $out: 'perf_writes' }]);
  const clone = db.collection('perf_writes');
  const built = [];
  for (const index of source.schema.indexes()) {
    const [key, options] = index;
    const { background: _background, ...rest } = options ?? {};
    const started = performance.now();
    const name = await clone.createIndex(key, rest);
    built.push({ name, ms: Math.round(performance.now() - started) });
  }

  const rows = await clone
    .find({ user: MAIN_USER_ID }, { projection: { conversationId: 1, tags: 1 } })
    .toArray();
  const tagged = rows.filter((row) => Array.isArray(row.tags) && row.tags.length > 0);
  const untagged = rows.filter((row) => !Array.isArray(row.tags) || row.tags.length === 0);
  const rand = createRandom(0x77);
  const measure = async (pool) => {
    const times = [];
    for (let i = 0; i < writes; i++) {
      const row = pool[rand.int(0, pool.length - 1)];
      const now = new Date(Date.parse('2026-12-02T00:00:00.000Z') + i);
      const started = performance.now();
      await clone.updateOne(
        { user: MAIN_USER_ID, conversationId: row.conversationId },
        {
          $set: { updatedAt: now, lastResponseAt: now, isMarkedUnread: false },
          $unset: { lastResponseIsManual: '' },
        },
      );
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    return {
      n: times.length,
      p50: Number(percentile(times, 50).toFixed(3)),
      p95: Number(percentile(times, 95).toFixed(3)),
      mean: Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(3)),
    };
  };
  /* Warm the clone's indexes into cache before timing. */
  await measure(untagged.slice(0, 200));
  const result = {
    scale,
    indexes: built.length,
    untagged: await measure(untagged),
    tagged: tagged.length ? await measure(tagged) : null,
  };
  const stats = await db.command({ collStats: 'perf_writes', scale: 1024 });
  result.indexSizesKB = stats.indexSizes;
  result.totalIndexKB = stats.totalIndexSize;
  console.log(JSON.stringify(result));
  await clone.drop();
  await mongoose.disconnect();
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
