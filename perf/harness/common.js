/**
 * Shared setup for the Mongo read-path benchmark: environment, the app's module alias,
 * a deterministic PRNG, the seeded identities and the per-scale database names.
 *
 * Nothing here may point at the shared dev database: the URI defaults to a private
 * mongod and `assertPrivateUri` refuses port 27017.
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const SCALES = { '1k': 1_000, '10k': 10_000, '100k': 100_000 };
const DEFAULT_HOST = 'mongodb://127.0.0.1:27497';

/** Fixed clock for the seed, so every run writes byte-identical data. */
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const DAY = 86_400_000;
/** Far enough ahead that the TTL monitor never deletes a seeded row mid-study. */
const FAR_FUTURE = new Date(Date.parse('2036-01-01T00:00:00.000Z'));

const MAIN_USER_ID = '64b000000000000000000001';

function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      continue;
    }
    const [key, inline] = token.slice(2).split('=');
    if (inline !== undefined) {
      args[key] = inline;
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[key] = argv[++i];
    } else {
      args[key] = true;
    }
  }
  return args;
}

function assertPrivateUri(uri) {
  const { port, hostname } = new URL(uri);
  if (!port || port === '27017') {
    throw new Error(`Refusing ${uri}: the benchmark only runs against a private mongod`);
  }
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    throw new Error(`Refusing ${uri}: the benchmark only runs against a local mongod`);
  }
}

function dbUri(scale, host = process.env.PERF_MONGO_HOST || DEFAULT_HOST) {
  if (!SCALES[scale]) {
    throw new Error(`Unknown scale ${scale}; expected one of ${Object.keys(SCALES).join(', ')}`);
  }
  const uri = `${host}/perf_${scale}`;
  assertPrivateUri(uri);
  return uri;
}

/**
 * Environment the app modules read at require time. Redis, Meili and telemetry stay off;
 * the URI is set before anything requires `~/models`.
 */
function prepareAppEnv(uri) {
  process.env.MONGO_URI = uri;
  process.env.USE_REDIS = 'false';
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  process.env.CONSOLE_JSON = 'false';
  process.env.DEBUG_LOGGING = 'false';
  process.env.DEBUG_CONSOLE = 'false';
  process.env.ALLOW_SHARED_LINKS = 'true';
  process.env.CONFIG_PATH = process.env.PERF_CONFIG_PATH || path.join(__dirname, 'config.yaml');
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'perf-harness-jwt-secret';
  process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'perf-harness-refresh';
  process.env.CREDS_KEY =
    process.env.CREDS_KEY || 'f34be427ebb29de8d88c107a71546019685ed8b241d8f2ed00c3df97ad2566f0';
  process.env.CREDS_IV = process.env.CREDS_IV || 'e2341419ec3dd3d19b13a1a87fafcbfb';
  delete process.env.MEILI_HOST;
  delete process.env.MEILI_MASTER_KEY;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  require('module-alias')({ base: path.join(ROOT, 'api') });
}

/** mulberry32: small, fast and deterministic. */
function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (list) => list[Math.floor(next() * list.length)];
  const chance = (p) => next() < p;
  const hex = (length) => {
    let out = '';
    while (out.length < length) {
      out += Math.floor(next() * 0x100000000)
        .toString(16)
        .padStart(8, '0');
    }
    return out.slice(0, length);
  };
  const uuid = () => {
    const h = hex(32);
    const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  return { next, int, pick, chance, hex, uuid };
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return 0;
  }
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

module.exports = {
  ROOT,
  SCALES,
  T0,
  DAY,
  FAR_FUTURE,
  MAIN_USER_ID,
  parseArgs,
  assertPrivateUri,
  dbUri,
  prepareAppEnv,
  createRandom,
  percentile,
};
