import assert from 'node:assert/strict';
import { randomBytes, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

test('starts the signed-only Discord Compose service and handles a signed ping', async () => {
  const root = resolve(import.meta.dirname, '../..');
  const dir = await mkdtemp(join(tmpdir(), 'discord-compose-'));
  const keys = generateKeyPairSync('ed25519');
  const env = {
    ...process.env,
    DISCORD_SERVICE_TOKEN: randomBytes(32).toString('hex'),
    TEST_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
  };
  const image = env.DISCORD_TEST_NODE_IMAGE ?? 'node:24-alpine';
  const override = join(dir, 'test.yml');
  const args = [
    'compose',
    '--project-name',
    'discord-test-' + randomBytes(6).toString('hex'),
    '--project-directory',
    root,
    '-f',
    join(root, 'docker-compose.discord.yml'),
    '-f',
    override,
    '--profile',
    'discord',
  ];
  const compose = (...cmd) =>
    execFileSync('docker', [...args, ...cmd], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  try {
    await writeFile(
      override,
      `services:
  api:
    image: ${JSON.stringify(image)}
    environment:
      - TEST_PUBLIC_KEY
      - DISCORD_SERVICE_TOKEN
    volumes: !override
      - ./e2e/discord/control.mjs:/test/control.mjs:ro
    command: [node, /test/control.mjs]
  discord-gateway:
    image: ${JSON.stringify(image)}
    volumes:
      - ./packages/channel-gateway/dist/main.cjs:/test/main.cjs:ro
    command: [node, /test/main.cjs]
    ports: !override
      - "127.0.0.1::8080"
    environment:
      PORT: 8080
      LISTEN_HOST: 0.0.0.0
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/readyz').then(r=>process.exit(r.ok?0:1))"]
      interval: 1s
      timeout: 2s
      retries: 20
`,
    );
    const service = JSON.parse(compose('config', '--format', 'json')).services['discord-gateway'];
    assert.equal(service.environment.CHANNEL_PROVIDER, 'discord');
    assert.equal(service.environment.SLACK_APP_TOKEN, undefined);
    compose('up', '--detach', '--wait', '--wait-timeout', '45');
    const address = 'http://' + compose('port', 'discord-gateway', '8080').trim();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: 1, application_id: '123' });
    const signature = sign(null, Buffer.from(timestamp + body), keys.privateKey).toString('hex');
    const response = await fetch(address + '/discord/123/interactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-timestamp': timestamp,
        'x-signature-ed25519': signature,
      },
      body,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 1 });
  } finally {
    try {
      compose('down', '--volumes', '--remove-orphans');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
