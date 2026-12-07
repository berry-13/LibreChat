#!/usr/bin/env node
/**
 * Request driver for the read-path benchmark.
 *
 *   node perf/harness/bench.js --scale 10k --label baseline [--only list.,search.]
 *        [--iterations 100] [--seconds 8] [--explain] [--walk]
 *
 * For every action (one user action = one or more HTTP requests the client makes):
 *   1. profile pass: profiler level 2, a marker command before and after, then the
 *      profiled operations between markers give docs/keys examined, plans and server ms;
 *      the driver's command monitor gives the round trips;
 *   2. latency pass: profiler off, `iterations` runs (time-boxed), p50/p95 wall time;
 *   3. equivalence: a SHA-256 of every response body, in order.
 * `--walk` also pages through whole listings and records the ordered id list hash,
 * the count and any duplicate, the guard for lost or repeated rows.
 * Results land in perf/results/<label>/<scale>.json.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT, T0, DAY, parseArgs, percentile } = require('./common');
const { startApp } = require('./app');

const PROFILE_BYTES = 256 * 1024 * 1024;
const IGNORED_COMMANDS = new Set(['hello', 'isMaster', 'ping', 'endSessions', 'buildInfo']);

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** Long id lists (a search's `$in`) are summarized so result files stay reviewable. */
function trim(value) {
  if (Array.isArray(value)) {
    const ids = value.length > 8 && value.every((item) => typeof item !== 'object');
    if (ids || value.length > 64) {
      return [...value.slice(0, 3).map(trim), `... ${value.length - 3} more`];
    }
    return value.map(trim);
  }
  if (value && typeof value === 'object' && value.constructor === Object) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, trim(item)]));
  }
  return value;
}

function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) search.append(key, item);
    } else {
      search.append(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** Follows `nextCursor` until the listing ends; the whole drain is one user action. */
function drain(base, pageLimit = Infinity) {
  return async (request) => {
    const responses = [];
    let cursor;
    for (let page = 0; page < pageLimit; page++) {
      const response = await request('GET', `/api/convos${qs({ ...base, cursor })}`);
      responses.push(response);
      if (response.status !== 200) break;
      cursor = JSON.parse(response.text).nextCursor;
      if (!cursor) break;
    }
    return responses;
  };
}

const single = (url) => async (request) => [await request('GET', url)];

const sequence =
  (...steps) =>
  async (request) => {
    const responses = [];
    for (const step of steps) {
      responses.push(...(await step(request)));
    }
    return responses;
  };

/** The cursor that opens page `page` (0-based) of a listing, found by walking to it. */
async function cursorAt(request, base, page) {
  let cursor;
  for (let i = 0; i < page; i++) {
    const response = await request('GET', `/api/convos${qs({ ...base, cursor })}`);
    const next = JSON.parse(response.text).nextCursor;
    if (!next) return { cursor, page: i };
    cursor = next;
  }
  return { cursor, page };
}

async function buildCatalog(app, manifest) {
  const { request } = app;
  const recent = { sortBy: 'updatedAt', sortDirection: 'desc' };
  const unassigned = { ...recent, projectId: 'unassigned' };
  const [p0, , , , , , , p7] = manifest.projects;
  const deep = await cursorAt(request, recent, 40);
  const deeper = await cursorAt(request, recent, 200);
  const byTitle = { sortBy: 'title', sortDirection: 'asc' };
  const byTitleDesc = { sortBy: 'title', sortDirection: 'desc' };
  const archive = { isArchived: true, sortBy: 'archivedAt', sortDirection: 'desc' };
  const deepTitle = await cursorAt(request, byTitle, 40);
  const deepTitleDesc = await cursorAt(request, byTitleDesc, 40);
  const deepArchive = await cursorAt(request, archive, 40);
  const deepUnassigned = await cursorAt(request, unassigned, 40);
  const since = new Date(T0 - 7 * DAY).toISOString();
  const probe = manifest.probes;
  const actions = [
    ['list.unassigned', 'sidebar default list, first page', single(`/api/convos${qs(unassigned)}`)],
    [
      'list.all',
      'chats list without project scope, first page',
      single(`/api/convos${qs(recent)}`),
    ],
    [
      'list.deep',
      `chats list, page ${deep.page + 1}`,
      single(`/api/convos${qs({ ...recent, cursor: deep.cursor })}`),
    ],
    [
      'list.deep200',
      `chats list, page ${deeper.page + 1}`,
      single(`/api/convos${qs({ ...recent, cursor: deeper.cursor })}`),
    ],
    [
      'list.deepTitle',
      `title sort, page ${deepTitle.page + 1}`,
      single(`/api/convos${qs({ ...byTitle, cursor: deepTitle.cursor })}`),
    ],
    [
      'list.deepTitleDesc',
      `title sort descending, page ${deepTitleDesc.page + 1}`,
      single(`/api/convos${qs({ ...byTitleDesc, cursor: deepTitleDesc.cursor })}`),
    ],
    [
      'list.deepArchived',
      `archived chats, page ${deepArchive.page + 1}`,
      single(`/api/convos${qs({ ...archive, cursor: deepArchive.cursor })}`),
    ],
    [
      'list.deepUnassigned',
      `sidebar default list, page ${deepUnassigned.page + 1}`,
      single(`/api/convos${qs({ ...unassigned, cursor: deepUnassigned.cursor })}`),
    ],
    ['list.pinned', 'pinned section drain (100 per page)', drain({ pinned: true, limit: 100 })],
    [
      'list.archived',
      'archived chats table, first page',
      single(`/api/convos${qs({ isArchived: true, sortBy: 'archivedAt', sortDirection: 'desc' })}`),
    ],
    [
      'list.title',
      'workspace chats sorted by title',
      single(`/api/convos${qs({ sortBy: 'title', sortDirection: 'asc' })}`),
    ],
    [
      'list.tag',
      'bookmark filter, 1% tag',
      single(`/api/convos${qs({ ...recent, tags: 'research' })}`),
    ],
    [
      'list.tagRare',
      'bookmark filter, 0.02% tag',
      single(`/api/convos${qs({ ...recent, tags: 'music' })}`),
    ],
    [
      'list.project',
      'project section, 8% project',
      single(`/api/convos${qs({ ...recent, projectId: p0 })}`),
    ],
    [
      'list.projectRare',
      'project section, 0.1% project',
      single(`/api/convos${qs({ ...recent, projectId: p7 })}`),
    ],
    [
      'list.endpoint',
      'endpoint facet (5%)',
      single(`/api/convos${qs({ ...recent, endpoints: 'google' })}`),
    ],
    [
      'list.updatedAfter',
      'last-7-days facet',
      single(`/api/convos${qs({ ...recent, updatedAfter: since })}`),
    ],
    ['list.hasFiles', 'has-files facet', single(`/api/convos${qs({ ...recent, hasFiles: true })}`)],
    [
      'list.sharedOnly',
      'shared facet',
      single(`/api/convos${qs({ ...recent, sharedOnly: true })}`),
    ],
    [
      'search.rare',
      'sidebar search, 70 hits',
      single(`/api/convos${qs({ ...recent, search: manifest.searchTerms.rare })}`),
    ],
    [
      'search.common',
      'sidebar search, capped hits',
      single(`/api/convos${qs({ ...recent, search: manifest.searchTerms.common })}`),
    ],
    [
      'search.messages',
      'message search page',
      single(`/api/messages${qs({ search: manifest.searchTerms.common })}`),
    ],
    ['sidebar.tags', 'bookmark list', single('/api/tags')],
    ['sidebar.projects', 'project list', single('/api/projects')],
    [
      'sidebar.boot',
      'sidebar on load: list + pins + tags + projects',
      sequence(
        single(`/api/convos${qs(unassigned)}`),
        drain({ pinned: true, limit: 100 }),
        single('/api/tags'),
        single('/api/projects'),
      ),
    ],
    ...Object.entries(probe).map(([key, value]) => [
      `messages.${key}`,
      `open a ${value.messages}-message conversation (messages)`,
      single(`/api/messages/${value.conversationId}`),
    ]),
    [
      'convo.open',
      'open conversation: header + messages (40)',
      sequence(
        single(`/api/convos/${probe.m40.conversationId}`),
        single(`/api/messages/${probe.m40.conversationId}`),
      ),
    ],
  ];
  return actions.map(([name, description, run]) => ({ name, description, run }));
}

async function resetProfiler(db) {
  await db.command({ profile: 0 });
  await db
    .collection('system.profile')
    .drop()
    .catch(() => undefined);
  await db.createCollection('system.profile', { capped: true, size: PROFILE_BYTES });
}

function summarizeProfile(entries) {
  const ops = entries.map((entry) => {
    const command = entry.command ?? {};
    const name = Object.keys(command)[0] ?? entry.op;
    return {
      op: entry.op,
      command: name,
      collection: entry.ns?.split('.').slice(1).join('.'),
      keysExamined: entry.keysExamined ?? 0,
      docsExamined: entry.docsExamined ?? 0,
      nreturned: entry.nreturned ?? 0,
      millis: entry.millis ?? 0,
      planningMicros: entry.planningTimeMicros ?? 0,
      planSummary: entry.planSummary ?? '',
      hasSortStage: entry.hasSortStage === true,
      fromPlanCache: entry.fromPlanCache === true,
      responseLength: entry.responseLength ?? 0,
      shape: command.filter ?? command.pipeline?.[0]?.$match ?? command.query ?? null,
      sort: command.sort ?? null,
    };
  });
  const sum = (key) => ops.reduce((total, op) => total + op[key], 0);
  return {
    ops,
    serverOps: ops.length,
    keysExamined: sum('keysExamined'),
    docsExamined: sum('docsExamined'),
    nreturned: sum('nreturned'),
    serverMillis: sum('millis'),
    planningMicros: sum('planningMicros'),
  };
}

async function explainOps(db, entries) {
  const out = [];
  for (const entry of entries) {
    const command = { ...(entry.command ?? {}) };
    const name = Object.keys(command)[0];
    if (!['find', 'aggregate', 'count'].includes(name)) continue;
    for (const key of ['lsid', '$db', '$clusterTime', 'txnNumber', '$readPreference', 'cursor']) {
      if (key !== 'cursor' || name !== 'aggregate') delete command[key];
    }
    if (name === 'aggregate') command.cursor = {};
    try {
      const explained = await db.command({ explain: command, verbosity: 'executionStats' });
      const stats = explained.executionStats ?? explained.stages?.[0]?.$cursor?.executionStats;
      const planner = explained.queryPlanner ?? explained.stages?.[0]?.$cursor?.queryPlanner;
      out.push({
        command: name,
        collection: command[name],
        winningPlan: planner?.winningPlan,
        rejectedPlans: planner?.rejectedPlans?.length ?? 0,
        executionStats: stats && {
          nReturned: stats.nReturned,
          totalKeysExamined: stats.totalKeysExamined,
          totalDocsExamined: stats.totalDocsExamined,
          executionTimeMillis: stats.executionTimeMillis,
        },
      });
    } catch (error) {
      out.push({ command: name, error: error.message });
    }
  }
  return out;
}

async function measure(app, actions, options) {
  const db = app.mongoose.connection.db;
  const results = [];
  let commands = [];
  let capturing = false;
  const onStart = (event) => {
    if (capturing && !IGNORED_COMMANDS.has(event.commandName)) {
      commands.push({
        name: event.commandName,
        collection:
          event.commandName === 'getMore'
            ? event.command?.collection
            : event.command?.[event.commandName],
      });
    }
  };
  app.client.on('commandStarted', onStart);

  for (const action of actions) {
    /* Warm the plan cache and the storage cache the way a live server would be. */
    await action.run(app.request);
    await action.run(app.request);

    await resetProfiler(db);
    await db.command({ profile: 2 });
    commands = [];
    capturing = true;
    const responses = await action.run(app.request);
    capturing = false;
    const sent = commands;
    await db.command({ profile: 0 });
    const entries = await db
      .collection('system.profile')
      .find({ ns: { $not: /\.system\.profile$/ } })
      .sort({ $natural: 1 })
      .toArray();
    const profile = summarizeProfile(
      entries.filter((entry) => !(entry.op === 'command' && entry.command?.profile !== undefined)),
    );

    const times = [];
    const deadline = Date.now() + options.seconds * 1000;
    while (
      times.length < options.minIterations ||
      (times.length < options.iterations && Date.now() < deadline)
    ) {
      const started = process.hrtime.bigint();
      await action.run(app.request);
      times.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    times.sort((a, b) => a - b);

    const roundTrips = {};
    for (const command of sent) {
      const key = `${command.name}:${command.collection}`;
      roundTrips[key] = (roundTrips[key] ?? 0) + 1;
    }
    const result = {
      name: action.name,
      description: action.description,
      requests: responses.length,
      statuses: [...new Set(responses.map((response) => response.status))],
      bodyBytes: responses.reduce((total, response) => total + response.text.length, 0),
      hash: sha(responses.map((response) => sha(response.text)).join(':')),
      roundTrips: sent.length,
      roundTripsBy: roundTrips,
      ...profile,
      latency: {
        n: times.length,
        p50: percentile(times, 50),
        p95: percentile(times, 95),
        mean: times.reduce((a, b) => a + b, 0) / times.length,
      },
    };
    if (options.explain) {
      result.explain = await explainOps(db, entries);
    }
    results.push(result);
    console.log(
      `${action.name.padEnd(22)} ${String(result.statuses).padEnd(4)} rt=${String(result.roundTrips).padStart(3)} docs=${String(result.docsExamined).padStart(8)} keys=${String(result.keysExamined).padStart(8)} ret=${String(result.nreturned).padStart(6)} srv=${String(result.serverMillis).padStart(5)}ms p50=${result.latency.p50.toFixed(1).padStart(7)} p95=${result.latency.p95.toFixed(1).padStart(7)} n=${result.latency.n} ${result.hash.slice(0, 8)}`,
    );
  }
  app.client.off('commandStarted', onStart);
  return results;
}

/** Walks whole listings: the ordered ids must be identical across experiments. */
async function walk(app, manifest, maxPages = Infinity) {
  const recent = { sortBy: 'updatedAt', sortDirection: 'desc' };
  const listings = {
    all: recent,
    unassigned: { ...recent, projectId: 'unassigned' },
    archived: { isArchived: true, sortBy: 'archivedAt', sortDirection: 'desc' },
    title: { sortBy: 'title', sortDirection: 'asc' },
    titleDesc: { sortBy: 'title', sortDirection: 'desc' },
    created: { sortBy: 'createdAt', sortDirection: 'asc' },
    pinned: { pinned: true, limit: 100 },
    tag: { ...recent, tags: 'research' },
    project: { ...recent, projectId: manifest.projects[0] },
    search: { ...recent, search: manifest.searchTerms.common },
  };
  const out = {};
  for (const [name, base] of Object.entries(listings)) {
    const ids = [];
    let cursor;
    let pages = 0;
    for (;;) {
      const response = await app.request('GET', `/api/convos${qs({ ...base, cursor })}`);
      pages += 1;
      if (response.status !== 200) {
        throw new Error(`walk ${name} failed with ${response.status}: ${response.text}`);
      }
      const body = JSON.parse(response.text);
      ids.push(...body.conversations.map((convo) => convo.conversationId));
      cursor = body.nextCursor;
      if (!cursor || pages >= maxPages) break;
    }
    const unique = new Set(ids).size;
    out[name] = {
      pages,
      count: ids.length,
      duplicates: ids.length - unique,
      hash: sha(ids.join(',')),
    };
    console.log(
      `walk ${name.padEnd(11)} pages=${pages} rows=${ids.length} dup=${ids.length - unique} ${out[name].hash.slice(0, 12)}`,
    );
  }
  return out;
}

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const label = args.label || 'adhoc';
  const options = {
    iterations: Number(args.iterations ?? 100),
    minIterations: Number(args['min-iterations'] ?? 15),
    seconds: Number(args.seconds ?? 8),
    explain: args.explain === true,
  };
  const app = await startApp(scale);
  try {
    const db = app.mongoose.connection.db;
    const manifest = await db.collection('perf_manifest').findOne({ _id: 'manifest' });
    let actions = await buildCatalog(app, manifest);
    if (typeof args.only === 'string') {
      const prefixes = args.only.split(',');
      actions = actions.filter((action) =>
        prefixes.some((prefix) => action.name.startsWith(prefix)),
      );
    }
    const indexes = {};
    for (const name of ['conversations', 'messages', 'agenttriggerdeliveries']) {
      indexes[name] = (await db.collection(name).indexes()).map((index) => index.name);
    }
    const results = await measure(app, actions, options);
    const walked = args.walk
      ? await walk(app, manifest, Number(args['walk-pages'] ?? Infinity))
      : undefined;
    const outDir = path.join(ROOT, 'perf/results', label);
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(
      outDir,
      `${scale}${args.only ? `-${String(args.only).replace(/[^a-z0-9]+/gi, '_')}` : ''}.json`,
    );
    fs.writeFileSync(
      file,
      JSON.stringify(
        trim({
          label,
          scale,
          at: new Date().toISOString(),
          options,
          manifest,
          indexes,
          results,
          walk: walked,
        }),
        null,
        1,
      ),
    );
    console.log(`wrote ${path.relative(ROOT, file)}`);
  } finally {
    await app.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
