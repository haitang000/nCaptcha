import { test, expect } from '@playwright/test';
import { rotateByKeyboard } from './keyboard-helper.js';

const choose = (page, name) => page.locator('fieldset label').filter({ hasText: name }).click();
const responseFor = (page, path) => page.waitForResponse(async response =>
  response.url().endsWith('/preview/' + path) && (response.ok() || (await response.json()).code !== 'TOO_FAST'));

test('预览可切换三种验证，取消拼图后回正两题并核验，切换后清空结果', async ({ page }, info) => {
  await page.goto('/preview');
  await expect(page.getByRole('group', { name: '选择验证方式' }).getByRole('radio')).toHaveCount(3);
  await expect(page.getByRole('group', { name: '呼出方式' }).getByRole('radio')).toHaveCount(2);
  await expect(page.getByRole('radio', { name: '滑块拼图' })).toBeChecked();
  await expect(page.locator('dialog')).toHaveCount(0);
  const widget = page.locator('.widget');
  await expect(widget).toBeVisible();
  await page.screenshot({ path: `test-results/preview-${info.project.name}.png`, scale: 'css' });
  await widget.click();
  await expect(page.locator('.stage .piece')).toBeVisible();
  const cancel = responseFor(page, 'puzzle/v1/cancel');
  await page.keyboard.press('Escape');
  expect((await (await cancel).json()).cancelled).toBe(true);
  await choose(page, '图片回正');
  await expect(widget).toHaveCount(1);
  const opened = responseFor(page, 'strict/v1/verify');
  await widget.click();
  let { challenge } = await (await opened).json();
  const consumed = responseFor(page, 'strict/submit');
  for (const round of [1, 2]) {
    expect(challenge.round).toBe(round);
    await expect(page.locator('dialog h3')).toContainText('使图片方向为正');
    await expect(page.locator('.stage .piece')).toHaveCount(0);
    await expect(page.locator('.range')).toBeEnabled();
    const state = await (await page.request.get('/state')).json();
    const answered = responseFor(page, 'strict/v1/challenge');
    await rotateByKeyboard(page.locator('.range'), (360 - state[challenge.id].answer) % 360);
    challenge = (await (await answered).json()).challenge;
  }
  expect((await consumed).ok()).toBe(true);
  await expect(page.getByRole('button', { name: '再玩一次' })).toBeVisible();
  await choose(page, '单击验证');
  await expect(widget).toHaveText('我不是机器人');
  await expect(page.locator('#again')).toBeHidden();
  const click = responseFor(page, 'click/v1/verify');
  await widget.click({ delay: 75 });
  // 自动化浏览器应在真实单击服务上被拒绝，不能因此弹出图片。
  expect((await (await click).json()).code).toBe('BEHAVIOR_REJECTED');
  await expect(widget).toHaveClass(/error/);
  await expect(page.locator('dialog')).toHaveCount(0);
  await choose(page, '滑块拼图');
  await expect(widget).toHaveText('我不是机器人');
  await expect(page.locator('.feedback')).toBeEmpty();
});

test('单击预览成功后可以重玩，切换方式会取消未完成的核验', async ({ page }) => {
  await page.goto('/preview');
  await choose(page, '单击验证');
  const widget = page.locator('.widget');
  // 仅模拟自动化浏览器无法触发的成功响应，服务端签发由单击专项测试覆盖。
  await page.route('**/preview/click/v1/verify', route => route.fulfill({
    json: { token: 'b'.repeat(64), expiresInMs: 30000, usableAfterMs: 0 },
  }));
  await page.route('**/preview/click/submit', route => route.fulfill({ json: { success: true } }), { times: 1 });
  await widget.click({ delay: 60 });
  await expect(page.locator('#hint')).toHaveText('单击验证成功！');
  await page.getByRole('button', { name: '再玩一次' }).click();
  await expect(widget).toHaveText('我不是机器人');
  const pending = new Promise(resolve => page.route('**/preview/click/submit', route => resolve(route)));
  await widget.click({ delay: 60 });
  const route = await pending;
  await choose(page, '图片回正');
  await route.fulfill({ json: { success: true } }).catch(() => {});
  await expect(page.locator('#hint')).toContainText('摆正');
  await expect(page.locator('#again')).toBeHidden();
  await expect(widget).toHaveCount(1);
});
