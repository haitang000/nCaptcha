import { test, expect } from '@playwright/test';
import { rotateByKeyboard } from './keyboard-helper.js';

const responseFor = (page, path) => page.waitForResponse(async response =>
  response.url().endsWith('/puzzle/' + path) && (response.ok() || (await response.json()).code !== 'TOO_FAST'));

async function ready(page, response) {
  const { challenge } = await (await response).json();
  expect(challenge.mode).toBe('puzzle');
  expect(challenge.answer).toBeUndefined();
  const range = page.locator('.range');
  await expect(range).toBeEnabled();
  await expect(range).toHaveValue('0');
  await expect(page.locator('.stage .piece')).toHaveAttribute('src', challenge.piece);
  await expect(page.locator('.stage .board')).toHaveAttribute('src', challenge.image);
  await page.locator('dialog').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const state = await (await page.request.get('/state')).json();
  return { ...challenge, answer: state[challenge.id].answer };
}

async function checkLayout(page) {
  const dialog = page.locator('dialog');
  await expect(dialog.locator('.puzzle-eyebrow')).toHaveCSS('text-align', 'center');
  await expect(dialog.locator('h3')).toHaveCSS('text-align', 'center');
  await expect(dialog.locator('h3')).toHaveCSS('font-weight', '300');
  await expect(dialog.locator('h3 strong')).toHaveText('拼图');
  const card = await dialog.boundingBox(), logo = await dialog.locator('.puzzle-logo').boundingBox();
  const refresh = await dialog.locator('.refresh').boundingBox();
  expect(logo).toMatchObject({ width: 99, height: 20 });
  expect(Math.abs(logo.x + logo.width / 2 - card.x - card.width / 2)).toBeLessThan(1);
  expect(logo.x + logo.width).toBeLessThan(refresh.x);
}

async function drag(page, mobile, target, distance) {
  const rect = await target.boundingBox();
  const from = { x: rect.x + Math.min(rect.width, rect.height) / 2, y: rect.y + rect.height / 2 };
  const touch = mobile ? await page.context().newCDPSession(page) : null;
  if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [from] });
  else { await page.mouse.move(from.x, from.y); await page.mouse.down(); }
  for (let i = 1; i <= 12; i++) {
    const point = { x: from.x + distance * i / 12, y: from.y };
    if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
    else await page.mouse.move(point.x, point.y);
    await page.waitForTimeout(12);
  }
  await expect(page.locator('.range')).toBeEnabled();
  if (touch) { await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await touch.detach(); }
  else await page.mouse.up();
}

test('拼图预览用滑块和直接拖图连续完成两题，消费令牌后可再玩', async ({ page, isMobile }, info) => {
  const opened = responseFor(page, 'v1/verify');
  await page.goto('/test/puzzle');
  const first = await ready(page, opened);
  await checkLayout(page);
  await expect(page.locator('.puzzle-eyebrow')).toHaveText('安全验证 · 第 1 / 2 题');
  await page.screenshot({ path: `test-results/slider-${info.project.name}.png` });
  const range = page.locator('.range'), stage = page.locator('.stage');
  const submitted = responseFor(page, 'v1/challenge');
  const track = await range.boundingBox();
  expect(track.height).toBe(64);
  await expect(range).toHaveCSS('border-radius', '999px');
  await drag(page, isMobile, range, (track.width - track.height) * first.answer / 208);
  const payload = (await submitted).request().postDataJSON();
  expect(payload.pointer).toBe(isMobile ? 'touch' : 'mouse');
  expect(payload.angle).toBeUndefined();
  expect(Math.abs(payload.position - first.answer)).toBeLessThanOrEqual(1);
  const second = await ready(page, submitted);
  expect(second.round).toBe(2);
  await expect(page.locator('.puzzle-eyebrow')).toHaveText('安全验证 · 第 2 / 2 题');
  const consumed = responseFor(page, 'submit');
  await drag(page, isMobile, stage.locator('.piece'), (await stage.boundingBox()).width * second.answer / 256);
  expect(await (await consumed).json()).toEqual({ success: true });
  await expect(page.locator('dialog')).toHaveCount(0);
  const replay = await page.request.post('/preview/puzzle/submit', { data: (await consumed).request().postDataJSON() });
  expect(replay.status()).toBe(400);
  const again = responseFor(page, 'v1/verify');
  await page.getByRole('button', { name: '再玩一次' }).click();
  expect((await ready(page, again)).round).toBe(1);
  await page.getByRole('button', { name: '取消验证' }).click();
  await expect(page.locator('dialog')).toHaveCount(0);
});

test('拼图在窄屏上支持换题、键盘边界、失败重试和取消', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const opened = responseFor(page, 'v1/verify');
  await page.goto('/test/puzzle');
  const first = await ready(page, opened);
  await checkLayout(page);
  expect(await page.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const cancelled = responseFor(page, 'v1/cancel'), refresh = responseFor(page, 'v1/verify');
  await page.getByRole('button', { name: '换一张' }).click();
  expect((await cancelled).request().postDataJSON().id).toBe(first.id);
  const next = await ready(page, refresh);
  const stage = page.locator('.stage');
  await stage.press('End'); await stage.press('ArrowRight');
  await expect(stage).toHaveAttribute('aria-valuenow', '208');
  await stage.press('Home'); await stage.press('ArrowLeft');
  await expect(stage).toHaveAttribute('aria-valuenow', '0');
  const wrong = responseFor(page, 'v1/challenge'), replacement = responseFor(page, 'v1/verify');
  await rotateByKeyboard(stage, 10);
  expect((await wrong).request().postDataJSON()).toMatchObject({ id: next.id, position: 10, keyboard: { startPosition: 0 } });
  expect((await wrong).status()).toBe(400);
  const fresh = await ready(page, replacement);
  expect(fresh.id).not.toBe(next.id);
  const solved = responseFor(page, 'v1/challenge');
  await rotateByKeyboard(page.locator('.range'), fresh.answer);
  expect((await ready(page, solved)).round).toBe(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog')).toHaveCount(0);
});
