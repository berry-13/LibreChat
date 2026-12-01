import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { NEW_CHAT_PATH, messagesView, replyPrompt, selectMockEndpoint, sendMessageAndWaitForCompletion } from '../helpers';

for (const [name, width, height, theme] of [
  ['desktop-light', 1280, 800, 'light'], ['desktop-dark', 1280, 800, 'dark'], ['mobile', 390, 844, 'light'],
] as const) {
  test.describe(name, () => {
    test.use({ viewport: { width, height }, colorScheme: theme });
    test('playground mode and editor', async ({page}) => {
      const dir = '/home/fleet/.cache/feat-2673/playground-after';
      await mkdir(dir, {recursive:true});
      await page.addInitScript(value => localStorage.setItem('color-theme',value),theme);
      await page.goto(NEW_CHAT_PATH);
      await selectMockEndpoint(page,{label:'Mock Provider A',model:'mock-model-a'});
      expect((await sendMessageAndWaitForCompletion(page,replyPrompt('message-history'))).ok()).toBeTruthy();
      if (name === 'desktop-light') await page.screencast.start({path:join(dir,'transitions.webm'),size:{width,height}});
      await page.locator(width < 600 ? '#header-menu-button' : '#export-menu-button').click();
      await page.getByRole('menuitemcheckbox',{name:'Playground mode'}).click();
      const gap=messagesView(page).getByRole('button',{name:'Insert message'}).first();
      await expect(gap).toBeVisible();
      await page.evaluate(()=>document.fonts.ready);
      await page.screenshot({path:join(dir,name+'-on.png'),animations:'disabled'});
      await gap.click();
      const editor=page.getByRole('form',{name:'Insert message'});
      await editor.getByRole('radio',{name:'Assistant'}).click();
      await editor.getByRole('textbox').fill('Keep the route under five miles.');
      await page.screenshot({path:join(dir,name+'-editor.png'),animations:'disabled'});
      await editor.getByRole('button',{name:'Cancel'}).click();
      await page.getByRole('button',{name:'Exit playground'}).click();
      await expect(page.locator('#prompt-textarea')).toBeEnabled();
      await page.screenshot({path:join(dir,name+'-exit.png'),animations:'disabled'});
      if (name === 'desktop-light') await page.screencast.stop();
    });
  });
}
