import { test, expect } from '@playwright/test';
import { rotateByKeyboard } from './keyboard-helper.js';

const select = (page, name) => page.locator('fieldset label').filter({ hasText: name }).click();
const submit = page => page.locator('#submit');

async function expectSuccessCard(page) {
  const card = page.getByRole('dialog', { name: '验证通过' });
  await expect.poll(() => card.locator('svg polyline').isVisible(), { intervals: [30] }).toBe(true);
  await expect(card).toHaveCSS('width', '96px');
  await expect(card).toHaveCSS('height', '96px');
  await expect(card.locator('svg')).toHaveCSS('stroke', /rgb\(8, 127, 91\)|rgb\(57, 217, 138\)/);
}

for (const mode of ['puzzle', 'strict']) test(`提交呼出 ${mode}：复用加载弹窗，连续验证后仅提交一次`, async ({ page }, info) => {
  await page.goto('/preview');
  await select(page, '提交时验证');
  if (mode === 'strict') await select(page, '图片回正');
  await expect(page.locator('.widget')).toHaveCount(0);
  if (mode === 'puzzle') await page.screenshot({ path: `test-results/submit-${info.project.name}.png`, scale: 'css' });
  const base = '**/preview/' + mode;
  const submissions = [];
  page.on('request', req => { if (req.url().endsWith('/submit')) submissions.push(req); });
  const request = new Promise(resolve => page.route(base + '/v1/verify', route => resolve(route), { times: 1 }));
  await submit(page).click();
  const route = await request;
  const dialog = page.locator('dialog[open]');
  await expect(dialog).toHaveClass(/preparing/);
  await expect(dialog).toHaveAccessibleName('正在验证');
  await expect(dialog).toHaveText('');
  await expect(dialog.locator('button')).toHaveCount(0);
  const dots = dialog.locator('.dots i');
  await expect(dots).toHaveCount(9);
  const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  await expect(dots.first()).toHaveCSS('background-color', dark ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)');
  await expect(submit(page)).toHaveAttribute('aria-busy', 'true');
  const original = await dialog.elementHandle();
  if (mode === 'puzzle') await page.screenshot({ path: `test-results/preparing-${info.project.name}.png`, scale: 'css' });
  const first = page.waitForResponse(base + '/v1/verify');
  await route.continue();
  let { challenge } = await (await first).json();
  await expect(dialog.locator('h3')).toBeVisible();
  expect(await original.evaluate(el => el.open && el.isConnected && !el.classList.contains('preparing'))).toBe(true);
  await expect(dialog).toHaveCount(1);
  await dialog.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  for (const round of [1, 2]) {
    expect(challenge.round).toBe(round);
    await expect(page.locator('.range')).toBeEnabled();
    const state = await (await page.request.get('/state')).json();
    const value = state[challenge.id].answer;
    const response = page.waitForResponse(r => r.url().endsWith('/v1/challenge') && r.ok());
    await rotateByKeyboard(page.locator('.range'), mode === 'puzzle' ? value : (360 - value) % 360);
    challenge = (await (await response).json()).challenge;
  }
  await expectSuccessCard(page);
  expect(await original.evaluate(el => el.open && el.classList.contains('passed'))).toBe(true);
  await expect(submit(page)).toHaveText('已提交');
  expect(submissions).toHaveLength(1);
  await page.getByRole('button', { name: '再玩一次' }).click();
  await expect(submit(page)).toBeEnabled();
  await select(page, '验证按钮');
  await expect(submit(page)).toBeHidden();
  await expect(page.locator('.widget')).toHaveText('我不是机器人');
});

test('加载中取消或销毁时清理弹窗，保留原按钮、表单校验和键盘操作', async ({ page }) => {
  await page.goto('/test');
  await page.evaluate(() => {
    document.querySelector('form').innerHTML = '<input required><button id="send" aria-busy="false">发送</button>';
    window.widget = Captcha.render('#one', { trigger: '#send', prewarm: false,
      fetch: () => new Promise(() => {}) });
  });
  const send = page.locator('#send');
  await send.click();
  await expect(page.locator('dialog')).toHaveCount(0);
  await page.locator('input[required]').fill('demo');
  await send.press('Enter');
  await expect(page.locator('.preparing')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(send).toHaveAttribute('aria-busy', 'false');
  await send.click();
  await expect(page.locator('.preparing')).toBeVisible();
  await page.mouse.click(8, 8);
  await expect(page.locator('dialog')).toHaveCount(0);
  await send.click();
  await expect(page.locator('dialog')).toBeVisible();
  await page.evaluate(() => widget.destroy());
  await expect(page.locator('dialog,.captcha-host')).toHaveCount(0);
  await expect(send).toHaveText('发送');
  await expect(send).toHaveAttribute('aria-busy', 'false');
  expect(await send.evaluate(el => el.dispatchEvent(new MouseEvent('click', { cancelable: true })))).toBe(true);
});

test('提交时单击验证采集真实触发按钮，不出题，失败可重试', async ({ page }) => {
  await page.goto('/preview?trigger=submit');
  await select(page, '单击验证');
  const button = submit(page);
  // :active 可能缩放按钮，采集时应以按下当帧的实际位置为准。
  await button.evaluate(el => el.addEventListener('pointerdown', () => {
    window.pressedRect = el.getBoundingClientRect().toJSON();
  }, { once: true }));
  const url = '**/preview/click/v1/verify';
  const response = page.waitForResponse(url);
  await button.click({ delay: 75 });
  const rejected = await response;
  expect(rejected.request().postDataJSON().click.target).toMatchObject(await page.evaluate(() => {
    const { x, y, width, height } = window.pressedRect;
    return { x, y, width, height };
  }));
  expect((await rejected.json()).code).toBe('BEHAVIOR_REJECTED');
  const failure = page.getByRole('dialog', { name: '验证失败' });
  await expect.poll(() => failure.locator('svg path').isVisible(), { intervals: [20] }).toBe(true);
  await expect(failure.locator('svg')).toHaveCSS('stroke', 'rgb(209, 42, 69)');
  await expect(failure.locator('.dots')).toHaveCount(0);
  if (!await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)) {
    await expect.poll(() => page.locator('.preparing').evaluateAll(els =>
      els.some(el => el.getAnimations().some(a => a.id === 'captcha-shake'))), { intervals: [20] }).toBe(true);
  }
  await expect(page.locator('dialog')).toHaveCount(0);
  await expect(page.locator('.feedback')).not.toBeEmpty();
  // 自动化浏览器的成功态用模拟响应验证。
  await page.route(url, route => route.fulfill({ json: { token: 'a'.repeat(64), expiresInMs: 30000, usableAfterMs: 0 } }));
  await page.route('**/preview/click/submit', route => route.fulfill({ json: { success: true } }));
  await button.press('Space', { delay: 60 });
  await expect(page.locator('.preparing')).toBeVisible();
  await expectSuccessCard(page);
  await expect(button).toHaveText('已提交');
  await expect(page.locator('.widget,dialog')).toHaveCount(0);
});
