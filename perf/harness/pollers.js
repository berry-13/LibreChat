#!/usr/bin/env node
/**
 * Background poller cost, measured on the real loops.
 *
 *   node perf/harness/pollers.js --scale 10k --label baseline [--warmup 4] [--minutes 5]
 *
 * Starts what the server starts at boot for durable agent triggers (the delivery engine,
 * its maintenance loop and the queued-turn lifecycle, through
 * `~/server/services/Agents/triggers`) plus the playground history recovery, lets them
 * settle into their idle cadence for `warmup` minutes, then profiles `minutes` minutes.
 * Output: per query shape, operations per minute and docs/keys examined, planning and
 * server time per minute; written to perf/results/<label>/pollers-<scale>.json.
 */
const fs = require('fs');
const path = require('path');
const { ROOT, dbUri, parseArgs, prepareAppEnv } = require('./common');

const PROFILE_BYTES = 256 * 1024 * 1024;

function shapeOf(value) {
  if (Array.isArray(value)) {
    return `[${value.length ? shapeOf(value[0]) : ''}]`;
  }
  if (value && typeof value === 'object' && !(value instanceof Date) && value._bsontype == null) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${key}:${shapeOf(value[key])}`)
      .join(',')}}`;
  }
  return '?';
}

function describe(entry) {
  const command = entry.command ?? {};
  const name = Object.keys(command)[0] ?? entry.op;
  const collection = entry.ns.split('.').slice(1).join('.');
  if (name === 'getMore') return `${collection} getMore`;
  const parts = [collection, name];
  const filter = command.filter ?? command.q ?? command.query ?? command.pipeline?.[0]?.$match;
  if (filter) parts.push(shapeOf(filter));
  if (command.updates) parts.push(shapeOf(command.updates[0]?.q));
  if (command.deletes) parts.push(shapeOf(command.deletes[0]?.q));
  if (command.sort) parts.push(`sort${shapeOf(command.sort)}`);
  return parts.join(' ');
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const label = args.label || 'adhoc';
  const warmupMinutes = Number(args.warmup ?? 4);
  const minutes = Number(args.minutes ?? 5);
  const uri = dbUri(scale);
  prepareAppEnv(uri);

  const mongoose = require('mongoose');
  await mongoose.connect(uri, { bufferCommands: false, monitorCommands: true, autoIndex: false });
  require('~/db/models');
  const methods = require('~/models');
  const triggers = require('~/server/services/Agents/triggers');
  const db = mongoose.connection.db;

  const sent = new Map();
  let capturing = false;
  mongoose.connection.getClient().on('commandStarted', (event) => {
    if (!capturing || ['hello', 'isMaster', 'ping', 'endSessions'].includes(event.commandName)) {
      return;
    }
    const key = `${event.commandName}:${event.commandName === 'getMore' ? event.command.collection : event.command[event.commandName]}`;
    sent.set(key, (sent.get(key) ?? 0) + 1);
  });

  await db.command({ profile: 0 });
  await db
    .collection('system.profile')
    .drop()
    .catch(() => undefined);
  await db.createCollection('system.profile', { capped: true, size: PROFILE_BYTES });

  const started = Date.now();
  await triggers.initializeAgentTriggerService({
    address: { address: '127.0.0.1', family: 'IPv4', port: 3080 },
  });
  const stopPlayground = methods.startPlaygroundRecovery?.(undefined, undefined);
  console.log(`[pollers] started in ${Date.now() - started}ms; warming up ${warmupMinutes} min`);
  await wait(warmupMinutes * 60_000);

  await db.command({ profile: 2 });
  capturing = true;
  const windowStart = new Date();
  await wait(minutes * 60_000);
  capturing = false;
  await db.command({ profile: 0 });

  await triggers.stopAgentTriggerService().catch((error) => console.error(error));
  if (typeof stopPlayground === 'function') await stopPlayground();

  const entries = await db
    .collection('system.profile')
    .find({ ts: { $gte: windowStart }, ns: { $not: /\.system\.profile$/ } })
    .sort({ $natural: 1 })
    .toArray();
  const groups = new Map();
  for (const entry of entries) {
    if (entry.op === 'command' && entry.command?.profile !== undefined) continue;
    const key = describe(entry);
    const group = groups.get(key) ?? {
      shape: key,
      ops: 0,
      docsExamined: 0,
      keysExamined: 0,
      nreturned: 0,
      millis: 0,
      planningMicros: 0,
      cached: 0,
      plans: {},
    };
    group.ops += 1;
    group.docsExamined += entry.docsExamined ?? 0;
    group.keysExamined += entry.keysExamined ?? 0;
    group.nreturned += entry.nreturned ?? 0;
    group.millis += entry.millis ?? 0;
    group.planningMicros += entry.planningTimeMicros ?? 0;
    group.cached += entry.fromPlanCache ? 1 : 0;
    const plan = entry.planSummary ?? '';
    group.plans[plan] = (group.plans[plan] ?? 0) + 1;
    groups.set(key, group);
  }
  const perMinute = (value) => Math.round((value / minutes) * 100) / 100;
  const rows = [...groups.values()]
    .map((group) => ({
      ...group,
      opsPerMin: perMinute(group.ops),
      docsPerMin: perMinute(group.docsExamined),
      keysPerMin: perMinute(group.keysExamined),
      millisPerMin: perMinute(group.millis),
      planningMsPerMin: perMinute(group.planningMicros / 1000),
    }))
    .sort((a, b) => b.ops - a.ops);
  const totals = rows.reduce(
    (acc, row) => ({
      opsPerMin: acc.opsPerMin + row.opsPerMin,
      docsPerMin: acc.docsPerMin + row.docsPerMin,
      keysPerMin: acc.keysPerMin + row.keysPerMin,
      millisPerMin: acc.millisPerMin + row.millisPerMin,
      planningMsPerMin: acc.planningMsPerMin + row.planningMsPerMin,
    }),
    { opsPerMin: 0, docsPerMin: 0, keysPerMin: 0, millisPerMin: 0, planningMsPerMin: 0 },
  );
  const roundTripsPerMin = perMinute([...sent.values()].reduce((a, b) => a + b, 0));
  for (const row of rows) {
    console.log(
      `${String(row.opsPerMin).padStart(6)}/min docs=${String(row.docsPerMin).padStart(8)} keys=${String(row.keysPerMin).padStart(8)} plan=${String(row.planningMsPerMin).padStart(7)}ms srv=${String(row.millisPerMin).padStart(5)}ms cached=${row.cached}/${row.ops} ${row.shape.slice(0, 220)}`,
    );
    console.log(`        ${JSON.stringify(row.plans).slice(0, 300)}`);
  }
  console.log('[pollers] totals per minute', JSON.stringify({ ...totals, roundTripsPerMin }));
  const outDir = path.join(ROOT, 'perf/results', label);
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `pollers-${scale}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        label,
        scale,
        warmupMinutes,
        minutes,
        totals: { ...totals, roundTripsPerMin },
        roundTrips: Object.fromEntries(sent),
        rows,
      },
      null,
      1,
    ),
  );
  console.log(`wrote ${path.relative(ROOT, file)}`);
  await mongoose.disconnect();
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
