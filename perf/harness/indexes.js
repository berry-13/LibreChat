#!/usr/bin/env node
/**
 * Makes a seeded database's indexes match the current schemas, timing every build.
 *
 *   node perf/harness/indexes.js --scale 100k [--models Conversation,Message]
 *
 * Indexes the schema no longer declares are dropped and new ones are built one at a time,
 * so an experiment's index can be measured (build ms, size) and reverted by rebuilding
 * the previous schema and running this again.
 */
const { performance } = require('perf_hooks');
const { dbUri, parseArgs } = require('./common');

const DEFAULT_MODELS = ['Conversation', 'Message', 'SharedLink', 'AgentTriggerDelivery'];

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const names = typeof args.models === 'string' ? args.models.split(',') : DEFAULT_MODELS;
  const mongoose = require('mongoose');
  const { createModels } = require('@librechat/data-schemas');
  mongoose.set('autoIndex', false);
  await mongoose.connect(dbUri(scale), { autoIndex: false });
  createModels(mongoose);
  const report = {};
  for (const name of names) {
    const model = mongoose.models[name];
    const { toDrop, toCreate } = await model.diffIndexes();
    const entry = { dropped: [], created: [] };
    for (const index of toDrop) {
      await model.collection.dropIndex(index);
      entry.dropped.push(index);
    }
    const declared = model.schema.indexes();
    for (const key of toCreate) {
      const options =
        declared.find(([fields]) => JSON.stringify(fields) === JSON.stringify(key))?.[1] ?? {};
      const started = performance.now();
      const indexName = await model.collection.createIndex(key, options);
      const ms = Math.round(performance.now() - started);
      const stats = await mongoose.connection.db.command({
        collStats: model.collection.collectionName,
      });
      entry.created.push({
        name: indexName,
        key,
        options,
        buildMs: ms,
        sizeKB: Math.round((stats.indexSizes?.[indexName] ?? 0) / 1024),
      });
    }
    if (entry.dropped.length || entry.created.length) {
      report[name] = entry;
    }
  }
  console.log(JSON.stringify({ scale, ...report }));
  await mongoose.disconnect();
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
