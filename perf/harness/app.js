/**
 * Boots the real LibreChat read routes in-process against a private database:
 * `~/server/routes/{convos,messages,tags,projects}` over the app's own `~/models`, with
 * only JWT verification replaced (it sets `req.user` to the seeded main user) and the
 * Meili client faked (see fakeMeili.js). Every Mongo command the routes issue is the
 * one production issues.
 */
const http = require('http');
const path = require('path');
const Module = require('module');
const { ROOT, MAIN_USER_ID, dbUri, prepareAppEnv } = require('./common');
const fakeMeili = require('./fakeMeili');

function stubModule(file, exports) {
  const resolved = require.resolve(file);
  const mod = new Module(resolved);
  mod.filename = resolved;
  mod.loaded = true;
  mod.exports = exports;
  require.cache[resolved] = mod;
}

/**
 * @param {string} scale
 * @param {{ meili?: boolean, monitor?: (event: object) => void }} [options]
 */
async function startApp(scale, options = {}) {
  const uri = dbUri(scale);
  prepareAppEnv(uri);
  if (options.meili !== false) {
    fakeMeili.install();
  }

  const mongoose = require('mongoose');
  await mongoose.connect(uri, {
    bufferCommands: false,
    monitorCommands: true,
    autoIndex: process.env.PERF_AUTO_INDEX === 'true',
  });

  const user = await mongoose.connection.db
    .collection('users')
    .findOne({ _id: new mongoose.Types.ObjectId(MAIN_USER_ID) });
  if (!user) {
    throw new Error(`No seeded user in ${uri}; run perf/harness/seed.js --scale ${scale}`);
  }
  const reqUser = {
    ...user,
    id: MAIN_USER_ID,
    _id: user._id,
    role: user.role ?? 'USER',
  };
  delete reqUser.password;

  const passthrough = (_req, _res, next) => next();
  const auth = (req, _res, next) => {
    req.user = reqUser;
    next();
  };
  auth.requireRumProxyAuth = passthrough;
  auth.requireTermsAcceptance = passthrough;
  auth.requireTermsAcceptanceOnRead = passthrough;
  stubModule(path.join(ROOT, 'api/server/middleware/requireJwtAuth.js'), auth);

  const express = require('express');
  /* The server registers every model through `~/db/models` before any route loads. */
  require('~/db/models');
  const db = require('~/models');
  if (options.meili !== false) {
    fakeMeili.setHits(await mongoose.connection.db.collection('perf_search').find({}).toArray());
  }

  const app = express();
  app.use(express.json({ limit: '3mb' }));
  app.use('/api/messages', require('~/server/routes/messages'));
  app.use('/api/convos', require('~/server/routes/convos'));
  app.use('/api/projects', require('~/server/routes/projects'));
  app.use('/api/tags', require('~/server/routes/tags'));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  /** One request, fully read; returns status, body text and wall time in ms. */
  function request(method, url, body) {
    return new Promise((resolve, reject) => {
      const started = process.hrtime.bigint();
      const payload = body == null ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: url,
          method,
          agent,
          headers: payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {},
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const ms = Number(process.hrtime.bigint() - started) / 1e6;
            resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), ms });
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function close() {
    agent.destroy();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }

  return { mongoose, db, request, close, uri, client: mongoose.connection.getClient() };
}

module.exports = { startApp };
