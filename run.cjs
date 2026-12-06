/* fast-anything experiment driver: boots the LibreChat backend in-process with a
 * throwaway env (no provider keys), drives a fixed workload against it, then exits.
 * MODE=seed seeds data once; default MODE=load. Not part of the repo. */
const path = require('path');
const fs = require('fs');
const ROOT = '/home/fleet/cow/worktrees/librechat/scorpionfish';
const TMP = '/home/fleet/.ramtmp/fast-anything';
const PORT = '3890';
Object.assign(process.env, {
  NODE_ENV: 'development', HOST: '127.0.0.1', PORT,
  DOMAIN_SERVER: `http://localhost:${PORT}`, DOMAIN_CLIENT: 'http://localhost:3891',
  MONGO_URI: 'mongodb://127.0.0.1:27017/LibreChat_fastanything',
  USE_REDIS: 'true', REDIS_URI: 'redis://127.0.0.1:6379',
  REDIS_KEY_PREFIX: 'lc_berry-13-chore-fast-anything-experiment',
  CONFIG_PATH: path.join(TMP, 'librechat.fa.yaml'),
  JWT_SECRET: 'fa-throwaway-jwt-secret-0000000000000000', JWT_REFRESH_SECRET: 'fa-throwaway-refresh-secret-00000000000000',
  CREDS_KEY: '0'.repeat(63) + '1', CREDS_IV: '0'.repeat(31) + '2',
  ALLOW_REGISTRATION: 'true', ALLOW_EMAIL_LOGIN: 'true', ALLOW_SOCIAL_LOGIN: 'false',
  SEARCH: 'false', NO_INDEX: 'true', CHECK_BALANCE: 'false', LOG_TO_FILE: 'false',
  LOGIN_MAX: '100000', REGISTER_MAX: '100000', LOGIN_VIOLATION_SCORE: '0', REGISTRATION_VIOLATION_SCORE: '0',
  NON_BROWSER_VIOLATION_SCORE: '0', LIMIT_CONCURRENT_MESSAGES: 'false', BAN_VIOLATIONS: 'false',
  OPENAI_API_KEY: 'user_provided', LIBRECHAT_TEST_RUN_HOOK: path.join(ROOT, 'e2e/setup/fake-model.js'),
  MOCK_LLM_CHUNK_DELAY_MS: '1',
});
const MODE = process.env.FA_MODE || 'load';
const realOut = process.stdout.write.bind(process.stdout);
const logFd = fs.openSync(path.join(TMP, `app-${MODE}.log`), 'a');
const sink = (c) => { try { fs.writeSync(logFd, typeof c === 'string' ? c : Buffer.from(c)); } catch {} return true; };
process.stdout.write = sink; process.stderr.write = sink;
process.chdir(ROOT);
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0, bad = 0;
async function api(method, url, token, body, raw) {
  calls++;
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0 Safari/537.36', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (res.status >= 400) { bad++; fs.appendFileSync(path.join(TMP, 'bad.log'), `${method} ${url} ${res.status} ${text.slice(0, 120)}\n`); }
  if (raw) return text;
  try { return JSON.parse(text); } catch { return text; }
}
async function login(email, password) {
  const r = await api('POST', '/api/auth/login', null, { email, password });
  return r.token;
}
async function seed() {
  const mongo = require(path.join(ROOT, 'node_modules/mongodb'));
  for (let u = 0; u < 3; u++) {
    await api('POST', '/api/auth/register', null, { name: `FA User ${u}`, email: `fa${u}@example.test`, username: `fa${u}`, password: 'FaThrowaway#123', confirm_password: 'FaThrowaway#123' });
  }
  const client = await mongo.MongoClient.connect(process.env.MONGO_URI);
  const db = client.db();
  const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango uniform victor whiskey xray yankee zulu stream render cache token schema mongo redis agent prompt'.split(' ');
  let seedN = 42; const rnd = () => (seedN = (seedN * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const sentence = (n) => Array.from({ length: n }, () => words[Math.floor(rnd() * words.length)]).join(' ');
  for (let u = 0; u < 3; u++) {
    const user = await db.collection('users').findOne({ email: `fa${u}@example.test` });
    if (!user) throw new Error('user missing ' + u);
    const uid = user._id.toString();
    await db.collection('conversations').deleteMany({ user: uid }); await db.collection('messages').deleteMany({ user: uid });
    const convos = [], msgs = [];
    const nConvos = u === 0 ? 400 : 120;
    for (let c = 0; c < nConvos; c++) {
      const cid = `fa-${u}-${c}`.padEnd(36, '0').replace(/(.{8})(.{4})(.{4})(.{4})(.{12}).*/, '$1-$2-$3-$4-$5');
      const big = c < 3 ? 600 : c < 20 ? 60 : 6;
      const t0 = Date.now() - c * 3600e3;
      convos.push({ conversationId: cid, user: uid, title: `${sentence(3)} ${c}`, endpoint: 'Mock', endpointType: 'custom', model: 'mock-model', isArchived: false, tags: [], createdAt: new Date(t0), updatedAt: new Date(t0 + big * 1000), __v: 0 });
      let parent = '00000000-0000-0000-0000-000000000000';
      for (let m = 0; m < big; m++) {
        const mid = `${cid.slice(0, 24)}${String(m).padStart(12, '0')}`;
        const mine = m % 2 === 0;
        msgs.push({ messageId: mid, conversationId: cid, user: uid, parentMessageId: parent, sender: mine ? 'User' : 'Mock', isCreatedByUser: mine, endpoint: 'Mock', model: mine ? undefined : 'mock-model', text: mine ? sentence(12) : `## ${sentence(3)}\n\n${sentence(60)}\n\n- ${sentence(8)}\n- ${sentence(8)}\n\n\`\`\`js\nconst x = ${m};\n\`\`\``, tokenCount: 20 + (m % 50), unfinished: false, error: false, createdAt: new Date(t0 + m * 1000), updatedAt: new Date(t0 + m * 1000), __v: 0 });
        parent = mid;
      }
    }
    await db.collection('conversations').insertMany(convos); 
    for (let i = 0; i < msgs.length; i += 2000) await db.collection('messages').insertMany(msgs.slice(i, i + 2000));
    await db.collection('files').deleteMany({ user: user._id });
    await db.collection('files').insertMany(Array.from({ length: 60 }, (_, i) => ({ file_id: `fa-file-${u}-${i}`, user: user._id, filename: `doc-${i}.txt`, filepath: `/uploads/fa/doc-${i}.txt`, type: 'text/plain', bytes: 1000 + i, source: 'local', context: 'message_attachment', usage: 0, object: 'file', createdAt: new Date(), updatedAt: new Date(), __v: 0 })));
    process.stderr.write(`seeded user ${u}: ${convos.length} convos ${msgs.length} msgs\n`);
  }
  await client.close();
  const token = await login('fa0@example.test', 'FaThrowaway#123');
  for (let i = 0; i < 12; i++) await api('POST', '/api/agents', token, { name: `FA Agent ${i}`, description: sentence(10), instructions: sentence(30), provider: 'Mock', model: 'mock-model', tools: [] });
}
async function load() {
  const rounds = Number(process.env.FA_ROUNDS || 40);
  const toks = [];
  for (let u = 0; u < 3; u++) toks.push(await login(`fa${u}@example.test`, 'FaThrowaway#123'));
  await api('GET', '/api/config', null);
  for (let r = 0; r < rounds; r++) {
    await Promise.all(toks.map(async (t, u) => {
      await api('GET', '/api/user', t); await api('GET', '/api/endpoints', t); await api('GET', '/api/models', t);
      await api('GET', '/api/presets', t); await api('GET', '/api/tags', t);
      await api('GET', '/api/banner'); await api('GET', '/api/balance', t); await api('GET', '/api/files', t);
      await api('GET', '/api/agents?limit=20', t);
      let cur = null, ids = [];
      for (let p = 0; p < 4; p++) {
        const q = `/api/convos?limit=25${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`;
        const l = await api('GET', q, t); cur = l.nextCursor; ids.push(...(l.conversations || []).map((c) => c.conversationId));
        if (!cur) break;
      }
      for (const id of ids.slice(0, 8)) { await api('GET', `/api/convos/${id}`, t); await api('GET', `/api/messages/${id}`, t); }
      await api('GET', '/api/search/enable', t);
    }));
    if (r % 2 === 0) {
      await Promise.all(toks.map(async (t, u) => {
        const body = { text: `E2E_REPLY:round ${r} user ${u}`, sender: 'User', isCreatedByUser: true, parentMessageId: '00000000-0000-0000-0000-000000000000', messageId: `00000000-0000-4000-8000-${String(r * 10 + u).padStart(12, '0')}`, endpoint: 'Mock', endpointType: 'custom', model: 'mock-model', key: 'never', isTemporary: false, isRegenerate: false, isContinued: false };
        let a; for (let k = 0; k < 40; k++) { a = await api('POST', '/api/agents/chat/Mock', t, body); if (!a || a.code !== 'SERVER_NOT_READY') break; bad--; await sleep(250); }
        if (a && a.streamId) await api('GET', `/api/agents/chat/stream/${a.streamId}`, t, null, true);
      }));
    }
  }
}
(async () => {
  const idx = require(path.join(ROOT, 'api/server/index.js'));
  for (let i = 0; i < 200; i++) { try { const r = await fetch(base + '/health'); if (r.ok) break; } catch {} await sleep(250); }
  const t0 = Date.now();
  try { await (MODE === 'seed' ? seed() : load()); } catch (e) { sink(`DRIVER ERROR ${e.stack}\n`); bad++; }
  fs.appendFileSync(path.join(TMP, 'runs.log'), `${new Date().toISOString()} mode=${MODE} calls=${calls} bad=${bad} loadMs=${Date.now() - t0}\n`);
  realOut(`workload done: ${calls} requests, ${bad} errors\n`);
  await sleep(300);
  process.exit(bad ? 1 : 0);
})();
