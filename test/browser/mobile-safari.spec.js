import { test, expect } from '@playwright/test';

const widget = '.widget';
const verifyUrl = '**/click/v1/verify';
const mockToken = { token: 'a'.repeat(64), expiresInMs: 30000, usableAfterMs: 0 };

test('WebKit iPhone 触摸点击兼容鼠标型 click 并完成验证', async ({ page }) => {
  const submissions = [];
  await page.route('**/click/v1/pow?*', route => route.fulfill({ json: {
    mode: 'click', minSolveMs: 0, prefix: '0'.repeat(32), bits: 0, expiresInMs: 30000,
  } }));
  await page.route(verifyUrl, route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: mockToken });
  });
  await page.goto('/test');
  await page.evaluate(() => {
    window.successes = [];
    window.widget = Captcha.render('#one', {
      apiUrl: '/click/v1', prewarm: false, onSuccess: token => successes.push(token),
    });
  });
  const button = page.locator(widget);
  await button.tap();
  await expect(button).toHaveClass(/verified/, { timeout: 15000 });
  expect(submissions).toHaveLength(1);
  const body = submissions[0];
  expect(body.click.pointer).toBe('touch');
  expect(body.hints.pointer).toBe('touch');
  expect(body.click.trusted).toBe(true);
  expect(body.trajectory).toHaveLength(2);
  expect(await page.evaluate(() => widget.getToken())).toBe(mockToken.token);
  expect(await page.evaluate(() => successes)).toEqual([mockToken.token]);
});

test('WebKit iPhone 外部触发按钮的触摸点击同样完成验证', async ({ page }) => {
  const submissions = [];
  await page.route('**/click/v1/pow?*', route => route.fulfill({ json: {
    mode: 'click', minSolveMs: 0, prefix: '0'.repeat(32), bits: 0, expiresInMs: 30000,
  } }));
  await page.route(verifyUrl, route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: mockToken });
  });
  await page.goto('/test');
  await page.evaluate(() => {
    document.querySelector('form').innerHTML = '<button type="button" id="send">提交</button>';
    window.successes = [];
    window.widget = Captcha.render('#one', {
      apiUrl: '/click/v1', trigger: '#send', prewarm: false, onSuccess: token => successes.push(token),
    });
  });
  await page.locator('#send').tap();
  await expect.poll(() => page.evaluate(() => successes.length), { timeout: 15000 }).toBe(1);
  expect(submissions).toHaveLength(1);
  expect(submissions[0].click.pointer).toBe('touch');
  expect(submissions[0].hints.pointer).toBe('touch');
  expect(await page.evaluate(() => widget.getToken())).toBe(mockToken.token);
});
