import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from '../helpers';

async function open(page: Page) {
  await page.route('**/api/config', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: { ...config, interface: { ...config.interface, playground: true } },
    });
  });
  await page.goto(NEW_CHAT_PATH);
  await selectMockEndpoint(page, { label: 'Mock Provider A', model: 'mock-model-a' });
  expect(
    (await sendMessageAndWaitForCompletion(page, replyPrompt('playground'))).ok(),
  ).toBeTruthy();
}

test('playground preserves the composer draft across editing and exit', async ({ page }) => {
  await open(page);
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json: { revision: null, covered: [], manual: [], shared: [] },
    }),
  );
  const composer = page.locator('#prompt-textarea');
  await composer.fill('Draft for the next send');
  await page.locator('#export-menu-button').click();
  await page.getByRole('menuitemcheckbox', { name: 'Playground mode' }).click();
  await expect(composer).toBeDisabled();
  await messagesView(page).getByRole('button', { name: 'Insert message' }).first().click();
  const editor = page.getByRole('form', { name: 'Insert message' });
  await editor.getByRole('radio', { name: 'Assistant' }).click();
  await editor.getByRole('textbox').fill('Manually added text');
  await page.getByRole('button', { name: 'Exit playground' }).click();
  const discard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await discard.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor.getByRole('textbox')).toHaveValue('Manually added text');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Exit playground' }).click();
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveValue('Draft for the next send');
  await expect(messagesView(page).getByRole('button', { name: 'Insert message' })).toHaveCount(0);
});

test('protected history offers no playground toggle', async ({ page }) => {
  await open(page);
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json: { revision: null, covered: [], manual: [], shared: [], reason: 'agent_history_locked' },
    }),
  );
  const eligibility = page.waitForResponse((response) =>
    response.url().includes('/api/messages/playground/'),
  );
  await page.locator('#export-menu-button').click();
  await eligibility;
  await expect(page.getByRole('menuitemcheckbox', { name: 'Playground mode' })).toHaveCount(0);
});

test('reduced-motion toggling leaves the visible message anchored', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page);
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json: { revision: null, covered: [], manual: [], shared: [] },
    }),
  );
  const row = messagesView(page).getByTestId('message-body').first();
  const top = () => row.evaluate((el) => el.getBoundingClientRect().top);
  const initial = await top();
  await page.locator('#export-menu-button').click();
  await page.getByRole('menuitemcheckbox', { name: 'Playground mode' }).click();
  await expect(
    messagesView(page).getByRole('button', { name: 'Insert message' }).first(),
  ).toBeVisible();
  expect(Math.abs((await top()) - initial)).toBeLessThanOrEqual(1);
  await page.getByRole('button', { name: 'Exit playground' }).click();
  expect(Math.abs((await top()) - initial)).toBeLessThanOrEqual(1);
});

test('inserting an assistant turn submits the selected gap without a generation request', async ({
  page,
}) => {
  await open(page);
  const generations: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/api\/(agents|ask)(\/|$)/.test(new URL(request.url()).pathname)
    )
      generations.push(request.url());
  });
  await page.route('**/api/messages/playground/*', (route) =>
    route.fulfill({
      json:
        route.request().method() === 'POST'
          ? { messageId: 'manual-reply' }
          : { revision: 'previous', covered: [], manual: [], shared: [] },
    }),
  );
  await page.locator('#export-menu-button').click();
  await page.getByRole('menuitemcheckbox', { name: 'Playground mode' }).click();
  const gap = messagesView(page).getByRole('button', { name: 'Insert message' }).first();
  const parent = await gap.evaluate((button) => button.closest('.message-render')?.id);
  await gap.click();
  const editor = page.getByRole('form', { name: 'Insert message' });
  await editor.getByRole('radio', { name: 'Assistant' }).click();
  await editor.getByRole('textbox').fill('Keep the route under five miles.');
  const request = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().includes('/api/messages/playground/'),
  );
  await editor.getByRole('button', { name: 'Insert message' }).click();
  expect((await request).postDataJSON()).toEqual({
    requestId: expect.any(String),
    revision: 'previous',
    action: 'insert',
    parentMessageId: parent,
    role: 'assistant',
    text: 'Keep the route under five miles.',
  });
  await expect(editor).toHaveCount(0);
  await page.getByRole('button', { name: 'Exit playground' }).click();
  expect(generations).toEqual([]);
});
