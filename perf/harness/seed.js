#!/usr/bin/env node
/**
 * Deterministic seed for the Mongo read-path benchmark.
 *
 *   node perf/harness/seed.js --scale 10k [--noise 0.1]
 *
 * One main user owns `scale` conversations with a skewed message-count distribution
 * (mean about 22 messages, a 0.5% tail of 200-1000), tags, chat projects, files,
 * shared links, agents and pins; noise users add 10% more conversations so user-scoped
 * indexes are exercised; agent trigger deliveries model an idle automation queue
 * (retained successes, dead letters, future retries). The database is dropped first.
 * A `perf_manifest` document records the ids the request driver needs.
 */
const { performance } = require('perf_hooks');
const {
  T0,
  DAY,
  SCALES,
  FAR_FUTURE,
  MAIN_USER_ID,
  dbUri,
  parseArgs,
  createRandom,
} = require('./common');

const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const BATCH = 2_000;

const WORDS = (
  'react hook state effect render memo query cache index cursor mongo replica shard ' +
  'agent tool call schema migration deploy docker kubernetes helm chart ingress proxy ' +
  'budget invoice quarter forecast revenue churn cohort funnel retention pricing plan ' +
  'travel itinerary flight hotel museum dinner recipe pasta sauce garlic oven bake ' +
  'python script pandas dataframe numpy plot regression model train evaluate dataset ' +
  'essay outline thesis paragraph citation draft review edit grammar tone summary ' +
  'email reply meeting agenda notes action items follow up deadline project roadmap ' +
  'typescript interface generic union narrow compile error build bundle vite webpack ' +
  'security token oauth login session cookie header cors csrf policy audit access ' +
  'garden tomato soil water sunlight compost seed harvest weather forecast rain storm ' +
  'history empire war treaty king revolution economy trade route silk spice ocean ' +
  'guitar chord scale melody rhythm tempo song lyric verse chorus bridge practice ' +
  'workout run mile pace heart rate protein sleep stretch recovery injury knee back ' +
  'contract clause liability warranty indemnity termination notice party agreement ' +
  'linux kernel process memory thread lock mutex signal socket file descriptor pipe'
).split(' ');

const ENDPOINTS = [
  { endpoint: 'agents', weight: 0.5, models: ['gpt-4o', 'claude-sonnet-4-5', 'gemini-2.5-pro'] },
  { endpoint: 'openAI', weight: 0.25, models: ['gpt-4o', 'gpt-4.1', 'o3', 'gpt-4o-mini'] },
  { endpoint: 'anthropic', weight: 0.15, models: ['claude-sonnet-4-5', 'claude-opus-4-1'] },
  { endpoint: 'google', weight: 0.05, models: ['gemini-2.5-pro', 'gemini-2.5-flash'] },
  { endpoint: 'OpenRouter', weight: 0.05, models: ['meta-llama/llama-3.3-70b'] },
];

const TAGS = [
  { tag: 'work', share: 0.05 },
  { tag: 'personal', share: 0.03 },
  { tag: 'research', share: 0.01 },
  { tag: 'ideas', share: 0.005 },
  { tag: 'travel', share: 0.003 },
  { tag: 'code-review', share: 0.002 },
  { tag: 'recipes', share: 0.001 },
  { tag: 'health', share: 0.001 },
  { tag: 'finance', share: 0.0005 },
  { tag: 'legal', share: 0.0005 },
  { tag: 'music', share: 0.0002 },
  { tag: 'archive-me', share: 0.0001 },
];

const PROJECT_SHARES = [0.08, 0.05, 0.03, 0.02, 0.01, 0.005, 0.003, 0.001];

/** A vocabulary word (Meili's 1000-hit cap binds at every scale) and an injected rare word. */
const SEARCH_TERMS = { common: 'kubernetes', rare: 'zephyrine' };
const RARE_TITLES = 20;
const RARE_MESSAGES = 50;
const MAX_HITS = 1000;

/** Fixed sizes the message-load benchmark reads. */
const PROBES = [
  { key: 'm4', count: 4 },
  { key: 'm40', count: 40 },
  { key: 'm200', count: 200 },
  { key: 'm1000', count: 1000 },
];

function objectIdHex(seconds, counter) {
  return (
    Math.max(0, Math.floor(seconds)).toString(16).padStart(8, '0').slice(-8) +
    counter.toString(16).padStart(16, '0').slice(-16)
  );
}

function createIdFactory(ObjectId, salt) {
  let counter = salt * 1_000_000_000;
  return (date) => new ObjectId(objectIdHex(date.getTime() / 1000, counter++));
}

function buildTextPool(rand, size) {
  const parts = [];
  let length = 0;
  while (length < size) {
    const sentence = [];
    const words = rand.int(6, 18);
    for (let i = 0; i < words; i++) {
      sentence.push(rand.pick(WORDS));
    }
    const text = sentence.join(' ') + (rand.chance(0.2) ? '.\n\n' : '. ');
    parts.push(text);
    length += text.length;
  }
  return parts.join('');
}

/** One roll picks the first bucket whose cumulative bound exceeds it, then samples it. */
function bucket(rand, buckets) {
  const roll = rand.next();
  const found = buckets.find(([bound]) => roll < bound) ?? buckets[buckets.length - 1];
  return found[1]();
}

function messageCount(rand) {
  const roll = rand.next();
  if (roll < 0.5) return rand.int(2, 6);
  if (roll < 0.8) return rand.int(8, 24);
  if (roll < 0.95) return rand.int(26, 60);
  if (roll < 0.995) return rand.int(62, 200);
  return rand.int(202, 1000);
}

function pickEndpoint(rand) {
  let roll = rand.next();
  for (const option of ENDPOINTS) {
    roll -= option.weight;
    if (roll <= 0) return option;
  }
  return ENDPOINTS[0];
}

function title(rand) {
  if (rand.chance(0.03)) return 'New Chat';
  const words = [];
  const count = rand.int(2, 6);
  for (let i = 0; i < count; i++) words.push(rand.pick(WORDS));
  const text = words.join(' ');
  return text[0].toUpperCase() + text.slice(1);
}

class Writer {
  constructor(collection) {
    this.collection = collection;
    this.buffer = [];
    this.count = 0;
    this.pending = [];
  }
  async add(doc) {
    this.buffer.push(doc);
    if (this.buffer.length >= BATCH) {
      await this.flush();
    }
  }
  async flush() {
    if (this.buffer.length === 0) return;
    const docs = this.buffer;
    this.buffer = [];
    this.count += docs.length;
    this.pending.push(this.collection.insertMany(docs, { ordered: false }));
    if (this.pending.length >= 4) {
      await Promise.all(this.pending);
      this.pending = [];
    }
  }
  async close() {
    await this.flush();
    await Promise.all(this.pending);
    this.pending = [];
  }
}

async function seed({ scale, noiseShare }) {
  const mongoose = require('mongoose');
  const { createModels, createMethods } = require('@librechat/data-schemas');
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  const uri = dbUri(scale);
  await mongoose.connect(uri, { autoIndex: false });
  const models = createModels(mongoose);
  Object.assign(mongoose.models, models);
  const { ObjectId } = mongoose.Types;

  const started = performance.now();
  console.log(`[seed] dropping ${uri}`);
  await mongoose.connection.db.dropDatabase();

  const rand = createRandom(0x5eed + SCALES[scale]);
  const pool = buildTextPool(rand, 2_000_000);
  const text = (min, max) => {
    const length = rand.int(min, max);
    const start = rand.int(0, pool.length - length - 1);
    return pool.slice(start, start + length);
  };

  const col = (name) => mongoose.models[name].collection;
  const writers = {
    convos: new Writer(col('Conversation')),
    messages: new Writer(col('Message')),
    files: new Writer(col('File')),
    shares: new Writer(col('SharedLink')),
    deliveries: new Writer(col('AgentTriggerDelivery')),
  };
  const convoId = createIdFactory(ObjectId, 1);
  const messageId = createIdFactory(ObjectId, 2);
  const otherId = createIdFactory(ObjectId, 3);

  const mainUser = new ObjectId(MAIN_USER_ID);
  const noiseUsers = Array.from(
    { length: 50 },
    (_, i) => new ObjectId(`64b0000000000000000${(i + 2).toString(16).padStart(5, '0')}`),
  );
  await col('User').insertMany(
    [mainUser, ...noiseUsers].map((_id, i) => ({
      _id,
      name: i === 0 ? 'Perf Main' : `Perf Noise ${i}`,
      username: i === 0 ? 'perf-main' : `perf-noise-${i}`,
      email: i === 0 ? 'perf-main@example.invalid' : `perf-noise-${i}@example.invalid`,
      emailVerified: true,
      provider: 'local',
      role: 'USER',
      createdAt: new Date(T0 - 900 * DAY),
      updatedAt: new Date(T0 - 900 * DAY),
    })),
  );

  const agents = Array.from({ length: 20 }, (_, i) => ({
    _id: otherId(new Date(T0 - 800 * DAY + i * DAY)),
    id: `agent_${rand.hex(21)}`,
    name: `Agent ${i} ${rand.pick(WORDS)}`,
    description: text(40, 160),
    instructions: text(200, 1200),
    provider: rand.pick(['openAI', 'anthropic', 'google']),
    model: rand.pick(['gpt-4o', 'claude-sonnet-4-5', 'gemini-2.5-pro']),
    author: mainUser,
    authorName: 'Perf Main',
    tools: ['web_search', 'execute_code'].slice(0, rand.int(0, 2)),
    category: 'general',
    versions: [],
    createdAt: new Date(T0 - 800 * DAY + i * DAY),
    updatedAt: new Date(T0 - 700 * DAY + i * DAY),
  }));
  await col('Agent').insertMany(agents);

  const projects = PROJECT_SHARES.map((share, i) => ({
    _id: otherId(new Date(T0 - 600 * DAY + i * DAY)),
    name: `Project ${i} ${rand.pick(WORDS)}`,
    description: text(20, 120),
    instructions: i % 2 === 0 ? text(100, 400) : '',
    user: MAIN_USER_ID,
    file_ids: [],
    conversationCount: 0,
    lastConversationAt: null,
    lastConversationId: null,
    share,
    createdAt: new Date(T0 - 600 * DAY + i * DAY),
    updatedAt: new Date(T0 - 600 * DAY + i * DAY),
  }));

  const tagCounts = new Map(TAGS.map(({ tag }) => [tag, 0]));
  const manifest = {
    scale,
    mainUser: MAIN_USER_ID,
    probes: {},
    projects: projects.map((project) => String(project._id)),
    tags: TAGS.map(({ tag }) => tag),
    agents: agents.map((agent) => agent.id),
    searchTerms: {},
    counts: { conversations: 0, messages: 0, mainConversations: 0, mainMessages: 0 },
  };

  const searchHits = Object.fromEntries(
    Object.values(SEARCH_TERMS).map((term) => [term, { convos: [], messages: [] }]),
  );
  const spread = (count) =>
    new Set(
      Array.from({ length: count }, (_, i) => Math.floor(((i + 0.5) * SCALES[scale]) / count)),
    );
  const rareTitleAt = spread(RARE_TITLES);
  const rareMessageAt = spread(RARE_MESSAGES);
  const recordHits = (kind, hit, haystack) => {
    for (const term of Object.values(SEARCH_TERMS)) {
      const list = searchHits[term][kind];
      if (list.length < MAX_HITS && haystack.includes(term)) {
        list.push(hit);
      }
    }
  };

  const usedUpdatedAt = [];
  const probeAt = new Map(
    PROBES.map((probe, i) => [Math.floor((SCALES[scale] * (i + 1)) / (PROBES.length + 2)), probe]),
  );
  let pinnedLeft = 40;

  /**
   * Writes one conversation and its messages. Message rows go straight to the writer
   * so the 100k scale never holds more than a batch in memory.
   */
  async function writeConversation(user, options) {
    const { main, probe, index } = options;
    const age = bucket(rand, [
      [0.5, () => rand.next() * 90 * DAY],
      [0.8, () => (90 + rand.next() * 275) * DAY],
      [1, () => (365 + rand.next() * 365) * DAY],
    ]);
    const createdAt = new Date(T0 - age);
    const span = bucket(rand, [
      [0.6, () => rand.next() * 3_600_000],
      [0.85, () => rand.next() * DAY],
      [0.95, () => rand.next() * 30 * DAY],
      [1, () => rand.next() * 180 * DAY],
    ]);
    /* A chat still active at the clock had its last turn somewhere before it, not on it:
       clamping to the clock would stamp every active chat with one instant. */
    let updatedAt =
      createdAt.getTime() + span <= T0
        ? new Date(createdAt.getTime() + span)
        : new Date(createdAt.getTime() + rand.next() * (T0 - createdAt.getTime()));
    /* Imports and bulk moves stamp many rows with one instant; the cursor must survive ties. */
    if (main && usedUpdatedAt.length > 10 && rand.chance(0.01)) {
      const tie = usedUpdatedAt[rand.int(0, usedUpdatedAt.length - 1)];
      if (tie >= createdAt.getTime()) updatedAt = new Date(tie);
    }
    if (main && usedUpdatedAt.length < 5000) usedUpdatedAt.push(updatedAt.getTime());

    const endpointOption = pickEndpoint(rand);
    const model = rand.pick(endpointOption.models);
    const conversationId = rand.uuid();
    const count = probe ? probe.count : messageCount(rand);
    const isTemporary = !probe && rand.chance(0.01);
    const isChildThread = main && !probe && !isTemporary && rand.chance(0.005);
    const archivedRoll = rand.next();
    const isArchived = !probe && !isTemporary && archivedRoll < 0.15;
    const convo = {
      _id: convoId(createdAt),
      conversationId,
      user,
      title: title(rand),
      endpoint: endpointOption.endpoint,
      model,
      isTemporary,
      tags: [],
      files: undefined,
      resendFiles: true,
      createdAt,
      updatedAt,
      __v: 0,
    };
    if (endpointOption.endpoint === 'agents') {
      convo.agent_id = rand.pick(agents).id;
      convo.initial_agent_id = convo.agent_id;
    }
    if (main && rareTitleAt.has(index)) convo.title = `${convo.title} ${SEARCH_TERMS.rare}`;
    if (rand.chance(0.005)) delete convo.title;
    if (isTemporary) {
      convo.expiredAt = FAR_FUTURE;
    }
    if (isArchived) {
      convo.isArchived = true;
      if (rand.chance(0.97)) {
        const archiveWindow = Math.min(60 * DAY, T0 - updatedAt.getTime());
        convo.archivedAt = new Date(updatedAt.getTime() + rand.next() * archiveWindow);
      }
    } else if (!rand.chance(0.05)) {
      convo.isArchived = false;
    }
    if (isChildThread) {
      convo.subagentThread = {
        parentConversationId: rand.uuid(),
        threadId: rand.uuid(),
        agentId: rand.pick(agents).id,
      };
    }
    if (main && !isTemporary && !isChildThread) {
      for (const { tag, share } of TAGS) {
        if (rand.chance(share)) {
          convo.tags.push(tag);
          tagCounts.set(tag, tagCounts.get(tag) + 1);
        }
      }
      if (!isArchived) {
        let roll = rand.next();
        for (const project of projects) {
          roll -= project.share;
          if (roll <= 0) {
            convo.chatProjectId = String(project._id);
            project.conversationCount += 1;
            if (!project.lastConversationAt || updatedAt > project.lastConversationAt) {
              project.lastConversationAt = updatedAt;
              project.lastConversationId = conversationId;
            }
            break;
          }
        }
        if (pinnedLeft > 0 && rand.chance(Math.max(0.0004, 40 / SCALES[scale]))) {
          convo.pinned = true;
          pinnedLeft -= 1;
        }
      }
    }
    if (convo.chatProjectId === undefined) convo.chatProjectId = null;

    const fileIds = [];
    if (!isTemporary && rand.chance(0.08)) {
      const fileCount = rand.int(1, 3);
      for (let i = 0; i < fileCount; i++) {
        const file_id = rand.uuid();
        const image = rand.chance(0.6);
        fileIds.push(file_id);
        await writers.files.add({
          _id: otherId(createdAt),
          user: user === MAIN_USER_ID ? mainUser : new ObjectId(user),
          conversationId,
          file_id,
          bytes: rand.int(10_000, 5_000_000),
          filename: `${rand.pick(WORDS)}-${i}.${image ? 'png' : 'pdf'}`,
          originalName: `${rand.pick(WORDS)}-${i}.${image ? 'png' : 'pdf'}`,
          filepath: `/uploads/${user}/${file_id}`,
          object: 'file',
          type: image ? 'image/png' : 'application/pdf',
          usage: 1,
          source: 'local',
          context: 'message_attachment',
          embedded: false,
          ...(image ? { width: 1024, height: 768 } : {}),
          createdAt,
          updatedAt: createdAt,
        });
      }
      convo.files = fileIds;
    }
    if (convo.files === undefined) delete convo.files;

    const messageIds = [];
    let parent = NO_PARENT;
    let lastAssistant = null;
    const step = Math.max(1, (updatedAt.getTime() - createdAt.getTime()) / Math.max(1, count));
    const branchAt = count >= 6 && rand.chance(0.03) ? rand.int(2, count - 2) : -1;
    for (let i = 0; i < count; i++) {
      const at = new Date(createdAt.getTime() + Math.floor(i * step));
      const fromUser = i % 2 === 0;
      const id = rand.uuid();
      const doc = {
        _id: messageId(at),
        messageId: id,
        conversationId,
        user,
        parentMessageId: parent,
        isCreatedByUser: fromUser,
        sender: fromUser ? 'User' : model,
        model: fromUser ? null : model,
        endpoint: endpointOption.endpoint,
        error: false,
        unfinished: false,
        isTemporary,
        tokenCount: 0,
        createdAt: at,
        updatedAt: at,
        __v: 0,
      };
      if (isTemporary) doc.expiredAt = FAR_FUTURE;
      if (fromUser) {
        doc.text = text(40, 600);
        if (i === 0 && fileIds.length > 0) {
          doc.files = fileIds.map((file_id) => ({
            file_id,
            filepath: `/uploads/${user}/${file_id}`,
            type: 'image/png',
            filename: `${file_id}.png`,
            width: 1024,
            height: 768,
          }));
        }
      } else if (endpointOption.endpoint === 'agents') {
        doc.text = '';
        doc.content = [{ type: 'text', text: text(200, 3000) }];
        if (rand.chance(0.3)) {
          doc.content.unshift({
            type: 'tool_call',
            tool_call: {
              id: `call_${rand.hex(24)}`,
              name: rand.pick(['web_search', 'execute_code', 'file_search']),
              args: JSON.stringify({ query: text(10, 80) }),
              output: text(100, 1500),
              progress: 1,
              type: 'tool_call',
            },
          });
        }
        doc.finish_reason = 'stop';
      } else {
        doc.text = text(200, 3000);
        doc.finish_reason = 'stop';
      }
      doc.tokenCount = Math.ceil((doc.text.length + (doc.content?.[0]?.text?.length ?? 0)) / 4);
      if (!fromUser && rand.chance(0.02)) {
        doc.feedback = { rating: rand.chance(0.8) ? 'thumbsUp' : 'thumbsDown' };
      }
      if (main && i === 0 && rareMessageAt.has(index))
        doc.text = `${doc.text} ${SEARCH_TERMS.rare}`;
      if (main) {
        const body = doc.text || doc.content?.find((part) => part.type === 'text')?.text || '';
        recordHits(
          'messages',
          {
            messageId: id,
            conversationId,
            user,
            sender: doc.sender,
            isCreatedByUser: fromUser,
            text: body.slice(0, 200),
          },
          body,
        );
      }
      messageIds.push(doc._id);
      await writers.messages.add(doc);
      if (i === branchAt && !fromUser) {
        /* An edited reply: a sibling under the same parent, so the client sees a branch. */
        const sibling = {
          ...doc,
          _id: messageId(at),
          messageId: rand.uuid(),
          text: doc.text ? text(200, 1500) : '',
        };
        messageIds.push(sibling._id);
        await writers.messages.add(sibling);
      }
      if (!fromUser) lastAssistant = doc;
      parent = id;
    }
    convo.messages = messageIds;
    if (main && !isTemporary && !isChildThread && convo.title) {
      recordHits('convos', { conversationId, user, title: convo.title }, convo.title.toLowerCase());
    }
    if (lastAssistant) {
      convo.lastResponseAt = lastAssistant.createdAt;
      convo.lastResponseMessageId = lastAssistant.messageId;
      convo.lastSeenAt = rand.chance(0.9) ? lastAssistant.createdAt : new Date(0);
    }
    if (rand.chance(0.01)) convo.isMarkedUnread = true;
    await writers.convos.add(convo);

    if (main && !isTemporary && !isChildThread && rand.chance(0.01)) {
      await writers.shares.add({
        _id: otherId(updatedAt),
        conversationId,
        title: convo.title,
        user,
        messages: messageIds.slice(0, 50),
        shareId: rand.hex(24),
        isPublic: true,
        createdAt: updatedAt,
        updatedAt,
      });
    }
    if (probe) {
      manifest.probes[probe.key] = { conversationId, messages: messageIds.length };
    }
    manifest.counts.conversations += 1;
    manifest.counts.messages += messageIds.length;
    if (main) {
      manifest.counts.mainConversations += 1;
      manifest.counts.mainMessages += messageIds.length;
    }
  }

  const total = SCALES[scale];
  for (let i = 0; i < total; i++) {
    await writeConversation(MAIN_USER_ID, { main: true, probe: probeAt.get(i), index: i });
    if (i > 0 && i % 10_000 === 0) {
      console.log(
        `[seed] ${i}/${total} main conversations, ${writers.messages.count} messages, ${((performance.now() - started) / 1000).toFixed(0)}s`,
      );
    }
  }
  const noiseTotal = Math.round(total * noiseShare);
  for (let i = 0; i < noiseTotal; i++) {
    await writeConversation(String(rand.pick(noiseUsers)), { main: false });
  }

  await col('ConversationTag').insertMany(
    TAGS.map(({ tag }, position) => ({
      _id: otherId(new Date(T0 - 500 * DAY + position * DAY)),
      tag,
      user: MAIN_USER_ID,
      description: `${tag} chats`,
      count: tagCounts.get(tag),
      position,
      createdAt: new Date(T0 - 500 * DAY + position * DAY),
      updatedAt: new Date(T0 - 500 * DAY + position * DAY),
    })),
  );
  await col('ChatProject').insertMany(projects.map(({ share: _share, ...project }) => project));

  await seedDeliveries({ rand, total, writers, otherId, mainUser, noiseUsers, agents, text });

  for (const writer of Object.values(writers)) {
    await writer.close();
  }
  const insertSeconds = (performance.now() - started) / 1000;
  console.log(
    `[seed] inserted ${manifest.counts.conversations} conversations, ${manifest.counts.messages} messages in ${insertSeconds.toFixed(0)}s`,
  );

  /* Schema indexes, built once after the bulk insert, each timed. */
  const indexTimes = {};
  for (const name of [
    'Conversation',
    'Message',
    'File',
    'SharedLink',
    'ConversationTag',
    'ChatProject',
    'Agent',
    'User',
    'AgentTriggerDelivery',
    'AgentTriggerLaneSequence',
  ]) {
    const model = mongoose.models[name];
    if (!model) continue;
    const t = performance.now();
    await model.createIndexes();
    indexTimes[name] = Math.round(performance.now() - t);
  }
  console.log('[seed] index build ms', JSON.stringify(indexTimes));

  /* Roles the bookmark and project permission checks read. */
  const methods = createMethods(mongoose, {});
  await methods.initializeRoles?.();
  await methods.seedDefaultRoles?.();

  manifest.searchTerms = SEARCH_TERMS;
  manifest.searchHits = Object.fromEntries(
    Object.entries(searchHits).map(([term, hits]) => [
      term,
      { convos: hits.convos.length, messages: hits.messages.length },
    ]),
  );
  await mongoose.connection.db
    .collection('perf_search')
    .insertMany(Object.entries(searchHits).map(([term, hits]) => ({ _id: term, ...hits })));
  manifest.indexBuildMs = indexTimes;
  manifest.insertSeconds = Math.round(insertSeconds);
  await mongoose.connection.db
    .collection('perf_manifest')
    .insertOne({ _id: 'manifest', ...manifest });

  const stats = {};
  for (const name of ['conversations', 'messages', 'agenttriggerdeliveries', 'files']) {
    const s = await mongoose.connection.db.command({ collStats: name, scale: 1024 * 1024 });
    stats[name] = {
      count: s.count,
      dataMB: Math.round(s.size),
      storageMB: Math.round(s.storageSize),
      indexMB: Math.round(s.totalIndexSize),
      indexes: s.nindexes,
    };
  }
  console.log('[seed] collections', JSON.stringify(stats));
  console.log(
    `[seed] done in ${((performance.now() - started) / 1000).toFixed(0)}s`,
    JSON.stringify({ probes: manifest.probes, counts: manifest.counts, hits: manifest.searchHits }),
  );
  await mongoose.disconnect();
}

/**
 * An idle automation queue: retained successes and dead letters dominate, a few
 * retries and coalescing windows wait in the future, and nothing is claimable now.
 */
async function seedDeliveries({
  rand,
  total,
  writers,
  otherId,
  mainUser,
  noiseUsers,
  agents,
  text,
}) {
  const count = Math.max(200, Math.round(total / 4));
  const lanes = Array.from({ length: Math.max(10, Math.round(count / 200)) }, () => rand.hex(32));
  const sources = ['schedule', 'subscription', 'github', 'linear', 'background_tool_completion'];
  const laneSeq = new Map();
  for (let i = 0; i < count; i++) {
    const createdAt = new Date(T0 - rand.next() * 60 * DAY);
    const orderingKey = rand.pick(lanes);
    const laneSequence = (laneSeq.get(orderingKey) ?? 0) + 1;
    laneSeq.set(orderingKey, laneSequence);
    const user = rand.chance(0.7) ? mainUser : rand.pick(noiseUsers);
    const source = rand.pick(sources);
    const roll = rand.next();
    const capability =
      source === 'background_tool_completion' ? 'background_tool_completion_v1' : undefined;
    const base = {
      _id: otherId(createdAt),
      deliveryKey: rand.hex(64),
      fingerprint: rand.hex(64),
      orderingKey,
      laneSequence,
      envelope: {
        version: 1,
        event: {
          id: rand.uuid(),
          type: `${source}.fired`,
          source: { type: source, id: rand.hex(16) },
          occurredAt: createdAt.toISOString(),
          payload: { summary: text(40, 400) },
        },
        target: { agentId: rand.pick(agents).id, conversationId: rand.uuid() },
      },
      envelopeBytes: rand.int(400, 4000),
      user,
      attempts: 1,
      availableAt: createdAt,
      requeueCount: 0,
      createdAt,
      updatedAt: createdAt,
      __v: 0,
    };
    if (capability) {
      base.requiredWorkerCapability = capability;
    }
    if (roll < 0.93) {
      const settledAt = new Date(createdAt.getTime() + rand.int(1_000, 600_000));
      Object.assign(base, {
        status: 'succeeded',
        settledAt,
        updatedAt: settledAt,
        expiresAt: FAR_FUTURE,
        handling: {
          status: rand.chance(0.7) ? 'applied' : 'completed_no_action',
          conversationId: base.envelope.target.conversationId,
          streamId: rand.uuid(),
          generationCreatedAt: createdAt.getTime(),
          startedAt: createdAt,
          settledAt,
        },
        history: [{ attempt: 1, outcome: 'succeeded', at: settledAt, workerId: 'w-1' }],
        result: { ok: true },
      });
      if (capability) base.capabilityStatus = 'dead';
    } else if (roll < 0.95) {
      const settledAt = new Date(createdAt.getTime() + rand.int(1_000, 600_000));
      const error = {
        code: 'provider_error',
        message: 'Upstream provider returned 500',
        certainty: 'definite',
        retryable: false,
        attemptedAt: settledAt,
      };
      Object.assign(base, {
        status: capability ? 'capability_dead' : 'dead',
        attempts: 5,
        settledAt,
        updatedAt: settledAt,
        lastError: error,
        deadLetterExpiresAt: FAR_FUTURE,
        expiresAt: FAR_FUTURE,
        history: [{ attempt: 5, outcome: 'dead', at: settledAt, workerId: 'w-1', error }],
      });
      if (capability) base.capabilityStatus = 'dead';
    } else if (roll < 0.98) {
      /* Retries and schedules that are due after the study window. */
      Object.assign(base, {
        status: capability ? 'capability_pending' : 'pending',
        availableAt: FAR_FUTURE,
        attempts: rand.int(0, 3),
      });
      if (capability) {
        base.capabilityStatus = 'pending';
        base.claimAvailableAt = FAR_FUTURE;
      }
    } else {
      /* Waiting on a generation to settle; claimable only once it is expedited. */
      Object.assign(base, {
        status: 'pending',
        availableAt: FAR_FUTURE,
        completionSettleUntil: FAR_FUTURE,
        attempts: 0,
      });
    }
    await writers.deliveries.add(base);
  }
}

async function main() {
  const args = parseArgs();
  const scale = args.scale || '1k';
  const noiseShare = args.noise != null ? Number(args.noise) : 0.1;
  await seed({ scale, noiseShare });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
