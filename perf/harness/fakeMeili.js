/**
 * A stand-in for the `meilisearch` client, installed in the require cache before the app
 * models load, so the real `mongoMeili` plugin (and its Mongo populate step) runs while the
 * search engine itself answers from hit lists the seed recorded in `perf_search`.
 *
 * Only Mongo work is measured: Meili latency is outside the scope of this benchmark.
 */
const path = require('path');
const Module = require('module');
const { ROOT } = require('./common');

class MeiliSearchTimeOutError extends Error {}
class MeiliSearchApiError extends Error {}

/** term -> { convos: hit[], messages: hit[] }, filled by `setHits` once the db is readable. */
let hitsByTerm = new Map();

function setHits(rows) {
  hitsByTerm = new Map(rows.map((row) => [row._id, row]));
}

function pick(hit, attributes) {
  if (!Array.isArray(attributes) || attributes.length === 0 || attributes.includes('*')) {
    return { ...hit };
  }
  const out = {};
  for (const key of attributes) {
    if (hit[key] !== undefined) {
      out[key] = hit[key];
    }
  }
  return out;
}

function userFromFilter(filter) {
  const match = typeof filter === 'string' ? /user = "([^"]+)"/.exec(filter) : null;
  return match ? match[1] : null;
}

function createIndex(name) {
  return {
    uid: name,
    async getRawInfo() {
      return { uid: name, primaryKey: name === 'convos' ? 'conversationId' : 'messageId' };
    },
    async updateSettings() {
      return { taskUid: 0 };
    },
    async getSettings() {
      return { filterableAttributes: ['user'] };
    },
    async search(query, params = {}) {
      const row = hitsByTerm.get(String(query).trim().toLowerCase());
      const hitsFor = name === 'convos' ? row?.convos : row?.messages;
      const source = hitsFor ?? [];
      const user = userFromFilter(params.filter);
      const limit = params.limit ?? 20;
      const hits = source
        .filter((hit) => user == null || hit.user === user)
        .slice(params.offset ?? 0, (params.offset ?? 0) + limit)
        .map((hit) => pick(hit, params.attributesToRetrieve));
      return {
        hits,
        query,
        processingTimeMs: 0,
        limit,
        offset: params.offset ?? 0,
        estimatedTotalHits: source.length,
      };
    },
    async addDocuments() {
      return { taskUid: 0 };
    },
    async updateDocuments() {
      return { taskUid: 0 };
    },
    async addDocumentsInBatches() {
      return [];
    },
    async deleteDocument() {
      return { taskUid: 0 };
    },
    async deleteDocuments() {
      return { taskUid: 0 };
    },
    async getDocuments() {
      return { results: [], total: 0 };
    },
  };
}

class MeiliSearch {
  constructor(options) {
    this.options = options;
  }
  index(name) {
    return createIndex(name);
  }
  async createIndex() {
    return { taskUid: 0 };
  }
  async waitForTask() {
    return { status: 'succeeded' };
  }
  async health() {
    return { status: 'available' };
  }
  async getIndexes() {
    return { results: [] };
  }
}

const fake = {
  MeiliSearch,
  MeiliSearchTimeOutError,
  MeiliSearchApiError,
  Meilisearch: MeiliSearch,
};

/** Every copy the app could resolve gets the fake, whichever package requires it. */
function install() {
  const bases = ['', 'api', 'packages/api', 'packages/data-schemas'].map((dir) =>
    path.join(ROOT, dir),
  );
  const installed = new Set();
  for (const base of bases) {
    let resolved;
    try {
      resolved = require.resolve('meilisearch', { paths: [base] });
    } catch {
      continue;
    }
    if (installed.has(resolved)) {
      continue;
    }
    const mod = new Module(resolved);
    mod.filename = resolved;
    mod.loaded = true;
    mod.exports = fake;
    require.cache[resolved] = mod;
    installed.add(resolved);
  }
  process.env.MEILI_HOST = 'http://fake-meili.invalid';
  process.env.MEILI_MASTER_KEY = 'fake';
  return [...installed];
}

module.exports = { install, setHits };
