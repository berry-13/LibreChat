#!/usr/bin/env node
/**
 * Write cost of the trigger-delivery indexes, measured on a clone.
 *
 *   node perf/harness/writes-deliveries.js --scale 100k [--writes 3000]
 *     [--without name,name]
 *
 * Copies `agenttriggerdeliveries` into `perf_writes_deliveries`, builds the schema's
 * indexes on the clone (minus any named in `--without`), then replays a lifecycle update
 * (`$set` of status, capabilityStatus and updatedAt, as a claim or settle writes) on
 * random capability deliveries and on random plain ones, and reports p50/p95 per write.
 */
const { performance } = require('perf_hooks');
const { dbUri, parseArgs, percentile, createRandom } = require('./common');

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const writes = Number(args.writes ?? 3000);
  const without = new Set(typeof args.without === 'string' ? args.without.split(',') : []);
  const mongoose = require('mongoose');
  const { createModels } = require('@librechat/data-schemas');
  mongoose.set('autoIndex', false);
  await mongoose.connect(dbUri(scale), { autoIndex: false });
  createModels(mongoose);
  const db = mongoose.connection.db;
  const source = mongoose.models.AgentTriggerDelivery;

  await db
    .collection('perf_writes_deliveries')
    .drop()
    .catch(() => undefined);
  await source.aggregate([{ $match: {} }, { $out: 'perf_writes_deliveries' }]);
  const clone = db.collection('perf_writes_deliveries');
  const built = [];
  for (const [key, options] of source.schema.indexes()) {
    const { background: _background, ...rest } = options ?? {};
    const name = await clone.createIndex(key, rest);
    if (without.has(name)) {
      await clone.dropIndex(name);
      continue;
    }
    built.push(name);
  }

  const rows = await clone
    .find({}, { projection: { _id: 1, requiredWorkerCapability: 1 } })
    .toArray();
  const capability = rows.filter((row) => row.requiredWorkerCapability != null);
  const plain = rows.filter((row) => row.requiredWorkerCapability == null);
  const rand = createRandom(0x91);
  const measure = async (pool, withCapability) => {
    const times = [];
    for (let i = 0; i < writes; i++) {
      const row = pool[rand.int(0, pool.length - 1)];
      const now = new Date(Date.parse('2026-12-02T00:00:00.000Z') + i);
      const leased = i % 2 === 0;
      const started = performance.now();
      await clone.updateOne(
        { _id: row._id },
        {
          $set: {
            status: leased ? 'leased' : 'succeeded',
            updatedAt: now,
            ...(withCapability ? { capabilityStatus: leased ? 'leased' : 'dead' } : {}),
          },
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
  await measure(plain.slice(0, 200), false);
  const result = {
    scale,
    indexes: built.length,
    without: [...without],
    capabilityRows: capability.length,
    plainRows: plain.length,
    capability: await measure(capability, true),
    plain: await measure(plain, false),
  };
  const stats = await db.command({ collStats: 'perf_writes_deliveries', scale: 1024 });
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
