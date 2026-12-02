import { openAgentBuilder } from '../agents.helpers';
import { expect, test } from '../fixtures';

test.use({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });

test('recovers into Settings with the keyboard and manages an existing agent binding after reload', async ({
  page,
}) => {
  const id = 'agent_discord_binding';
  const user = {
    id: '000000000000000000000001',
    name: 'Fixture',
    email: 'fixture@example.test',
    role: 'ADMIN',
  };
  const agent = {
    id,
    name: 'Support fixture',
    provider: 'openAI',
    model: 'fixture',
    author: user.id,
    description: 'Support',
    instructions: 'Help.',
  };
  const applicationId = '123';
  const installationId = '842da913-f922-481c-b836-05d602562ccd';
  const revision = '12578f36-c33e-47dd-a63c-d4d10f155c94';
  const guild = {
    applicationId,
    installationId,
    revision,
    name: 'Engineering',
    guildId: '456',
    state: 'active',
  };
  let installed = false,
    bound = false,
    inspected = 0;
  await page.route('**/api/user', (r) => r.fulfill({ json: user }));
  await page.route('**/api/auth/refresh', (r) => r.fulfill({ json: { user, token: 'fixture' } }));
  await page.route('**/api/roles/*', (r) =>
    r.fulfill({
      json: {
        name: 'ADMIN',
        permissions: { AGENTS: { USE: true, CREATE: true }, REMOTE_AGENTS: { USE: true } },
      },
    }),
  );
  await page.route('**/api/endpoints', (r) =>
    r.fulfill({
      json: {
        agents: { capabilities: [], channels: { enabled: true, discord: { enabled: true } } },
        openAI: {},
      },
    }),
  );
  await page.route('**/api/agents?**', (r) => r.fulfill({ json: { data: [agent], after: null } }));
  await page.route('**/api/agents/' + id, (r) => r.fulfill({ json: agent }));
  await page.route('**/api/agents/' + id + '/channels', (r) => r.fulfill({ json: [] }));
  await page.route('**/api/channels/discord/apps', (r) =>
    r.fulfill({ json: { applications: [], setup: { oauthCallbackUrl: '/callback' } } }),
  );
  await page.route('**/api/channels/discord/guilds**', (r) =>
    r.fulfill({ json: { guilds: installed ? [guild] : [] } }),
  );
  await page.route('**/api/channels/discord/agents/*/bindings**', (r) =>
    r.fulfill({
      json: {
        bindings: bound
          ? [
              {
                installationId,
                applicationId,
                externalChannelId: '789',
                guildId: '456',
                serverName: 'Engineering',
                revision,
              },
            ]
          : [],
      },
    }),
  );
  await page.route(
    (url) => url.pathname === '/api/channels/discord/agents/' + id + '/binding',
    async (r) => {
      const method = r.request().method();
      if (method === 'GET') {
        inspected++;
        return r.fulfill({
          json: {
            assignedToThisAgent: bound,
            occupied: bound,
            revision: bound ? revision : undefined,
            inspection: {
              canAssign: true,
              applicationRevision: revision,
              installationRevision: revision,
            },
          },
        });
      }
      const change = r.request().postDataJSON();
      expect(change.externalChannelId).toBe('789');
      expect(change.installationId).toBe(installationId);
      if (method === 'DELETE') expect(change.expectedRevision).toBe(revision);
      bound = method === 'PUT';
      await r.fulfill({ json: { revision } });
    },
  );
  const openLibrary = async () => {
    const form = await openAgentBuilder(page);
    await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: agent.name, exact: true }).click();
    const add = form.getByRole('button', { name: 'Add channel' });
    await add.click();
    return { add, library: page.getByRole('dialog', { name: 'Channels', exact: true }) };
  };
  if (process.env.CONSENT_BEFORE) {
    const { library } = await openLibrary();
    await expect(library).toBeVisible();
    await expect(library.getByRole('button', { name: /Discord/ })).toHaveCount(0);
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-parent-builder.png' });
    return;
  }
  const show = async () => {
    const { add, library } = await openLibrary();
    await library.getByRole('button', { name: /Discord/ }).click();
    return { add, dialog: page.getByRole('dialog', { name: 'Discord channel link or ID' }) };
  };
  const first = await show();
  const recovery = first.dialog.getByRole('button', { name: 'Take me there' });
  await recovery.focus();
  await page.keyboard.press('Enter');
  const settings = page.getByRole('dialog', { name: /Settings/ });
  await expect(settings.getByRole('heading', { name: 'Discord applications' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(first.add).toBeFocused();
  installed = true;
  const { dialog } = await show();
  await dialog.getByRole('combobox', { name: 'Discord server' }).click();
  await page.getByRole('option', { name: /Engineering/ }).click();
  const input = dialog.getByLabel('Discord channel link or ID');
  await input.fill('https://discord.com/channels/888/789');
  await expect(dialog.getByRole('button', { name: 'Assign', exact: true })).toBeDisabled();
  expect(inspected).toBe(0);
  await input.fill('https://discord.com/channels/456/789');
  await dialog.getByRole('button', { name: 'Assign', exact: true }).click();
  await expect(dialog.getByRole('button', { name: /Engineering.*789/ })).toBeVisible();
  await page.reload();
  const restored = (await show()).dialog;
  await restored.getByRole('button', { name: /Engineering.*789/ }).click();
  if (process.env.E2E_CHANNEL_VISUAL_PREFIX)
    await page.screenshot({ path: process.env.E2E_CHANNEL_VISUAL_PREFIX + '-builder.png' });
  await restored.getByRole('button', { name: 'Remove assignment' }).click();
  await restored.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(restored.getByRole('button', { name: /Engineering.*789/ })).toHaveCount(0);
});
