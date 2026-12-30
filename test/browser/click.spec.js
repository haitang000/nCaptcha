import { test, expect } from '@playwright/test';
import { assessClickBehavior } from '../../src/click.js';
import { clickHeaders } from '../fixtures/click-scenarios.js';

const widget = '.widget';
const verifyUrl = '**/click/v1/verify';
const mockToken = { token: 'a'.repeat(64), expiresInMs: 30000, usableAfterMs: 50 };

test('纯文本验证请求遇旧版 415 时改用 JSON 重试', async ({ page }) => {
  await page.goto('/test');
  await page.evaluate(() => {
    window.attempts = [];
    window.widget = Captcha.render('#one', { apiUrl: '/click/v1', prewarm: false,
      fetch: async (url, init) => {
        const type = init.headers['Content-Type'];
        window.attempts.push([url.split('/').at(-1), type]);
        if (type === 'text/plain') return Response.json({ error: '请发送 application/json', code: 'CONTENT_TYPE' }, { status: 415 });
        if (url.includes('/pow')) return Response.json({ mode: 'click', minSolveMs: 0, prefix: '0'.repeat(32), bits: 0, expiresInMs: 30000 });
        return Response.json({ token: 'a'.repeat(64), expiresInMs: 30000, usableAfterMs: 0 });
      },
    });
  });
  await page.locator(widget).click({ delay: 60 });
  await expect(page.locator(widget)).toHaveClass(/verified/);
  expect(await page.evaluate(() => attempts)).toEqual([
    ['pow?action=default', 'text/plain'], ['pow?action=default', 'application/json'],
    ['verify', 'text/plain'], ['verify', 'application/json'],
  ]);
});

test('信誉查询在首次求解期间完成时自动提高 PoW 并重试，不需要再次点击', async ({ page }) => {
  await page.goto('/test');
  await page.evaluate(() => {
    window.counts = { pow: 0, verify: 0 };
    window.prefixes = [];
    window.widget = Captcha.render('#one', { apiUrl: '/click/v1', prewarm: false,
      fetch: async url => {
        if (url.includes('/pow')) {
          counts.pow++;
          const prefix = String(counts.pow).repeat(32).slice(0, 32);
          prefixes.push(prefix);
          return Response.json({ mode: 'click', minSolveMs: 0, prefix, bits: counts.pow === 1 ? 0 : 2, expiresInMs: 30000 });
        }
        counts.verify++;
        if (counts.verify === 1) return Response.json({ code: 'POW_RETRY', error: '风险核验已完成，需要重新计算验证凭证' }, { status: 409 });
        return Response.json({ token: 'a'.repeat(64), expiresInMs: 30000, usableAfterMs: 0 });
      },
    });
  });
  await page.locator(widget).click({ delay: 60 });
  await expect(page.locator(widget)).toHaveClass(/verified/);
  const state = await page.evaluate(() => ({ counts, prefixes }));
  expect(state.counts).toEqual({ pow: 2, verify: 2 });
  expect(state.prefixes[0]).not.toBe(state.prefixes[1]);
});

test('单击重置后聚焦预热，成功反馈与等待并行且不提前交付令牌', async ({ page }) => {
  await page.goto('/test');
  await page.evaluate(() => {
    document.querySelector('form').innerHTML = '<button type="button" id="send">提交</button>';
    window.counts = { proof: 0, verify: 0 };
    window.widget = Captcha.render('#one', {
      trigger: '#send',
      fetch: async url => {
        if (url.includes('/pow')) {
          counts.proof++;
          return Response.json({ mode: 'click', minSolveMs: 0, prefix: '0'.repeat(32), bits: 0, expiresInMs: 30000 });
        }
        counts.verify++;
        window.ready = performance.now() + 600;
        return Response.json({ token: 'a'.repeat(64), usableAfterMs: 600, expiresInMs: 30000 });
      },
      onSuccess() { window.finished = performance.now(); },
    });
    const root = document.querySelector('.captcha-host').shadowRoot;
    new MutationObserver(() => {
      if (root.querySelector('.passed') && !window.feedback) {
        window.feedback = { time: performance.now(), token: widget.getToken() };
      }
    }).observe(root, { subtree: true, attributes: true });
  });
  await page.evaluate(() => widget.reset());
  await page.locator('#send').focus();
  expect(await page.evaluate(() => counts)).toEqual({ proof: 2, verify: 0 });
  await page.locator('#send').press('Enter');
  await expect.poll(() => page.evaluate(() => !!window.finished)).toBe(true);
  const result = await page.evaluate(() => ({ feedback, finished, ready, counts }));
  expect(result.feedback.time).toBeLessThan(result.ready);
  expect(result.feedback.token).toBeNull();
  expect(result.finished).toBeGreaterThanOrEqual(result.ready);
  expect(result.counts).toEqual({ proof: 2, verify: 1 });
});

test('真实单击服务拒绝自动化浏览器且不回退到图片', async ({ page }) => {
  const response = page.waitForResponse(verifyUrl);
  await page.goto('/test/click');
  await page.locator(widget).click({ delay: 70 });
  const result = await response;
  expect(result.request().postDataJSON().click.webdriver).toBe(true);
  expect(result.status()).toBe(403);
  expect((await result.json()).code).toBe('BEHAVIOR_REJECTED');
  await expect(page.locator(widget)).toHaveClass(/error/);
  await expect(page.locator('dialog,input[type=range]')).toHaveCount(0);
  expect(await page.evaluate(() => widget.getToken())).toBeNull();
});

for (const input of ['pointer', 'Enter', 'Space']) test('单击交互只提交一次，快照正确且无弹窗 ' + input, async ({ page, isMobile }) => {
  const submissions = [];
  // Playwright 本身是自动化程序。组件成功态由模拟令牌覆盖，真实签发另由 HTTP 测试覆盖。
  await page.route(verifyUrl, route => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: mockToken });
  });
  await page.goto('/test');
  await page.evaluate(prewarm => {
    window.successes = [];
    window.widget = Captcha.render('#one', { apiUrl: '/click/v1', prewarm, onSuccess: token => successes.push(token) });
  }, input === 'Space');
  const button = page.locator(widget);
  await expect(button).toBeVisible();
  if (input !== 'pointer') await button.press(input, { delay: 65 });
  else if (isMobile) {
    const box = await button.boundingBox(), session = await page.context().newCDPSession(page);
    await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 28, y: box.y + 23 }] });
    await page.waitForTimeout(80);
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await session.detach();
  } else await button.click({ delay: 70 });
  await expect(button).toHaveClass(/verified/);
  await expect(page.locator('dialog,input[type=range]')).toHaveCount(0);
  expect(submissions).toHaveLength(1);
  const body = submissions[0];
  const pointer = input === 'pointer' ? isMobile ? 'touch' : 'mouse' : 'keyboard';
  expect(body.click.pointer).toBe(pointer);
  expect(body.hints.pointer).toBe(pointer);
  expect(body.click.trusted).toBe(true);
  expect(assessClickBehavior(body, { requestHeaders: clickHeaders }).reasons).toEqual(['CLICK_UNTRUSTED']);
  expect(await page.evaluate(() => widget.verify())).toBe(mockToken.token);
  expect(await page.evaluate(() => successes)).toEqual([mockToken.token]);
  await page.evaluate(() => widget.reset());
  expect(await page.evaluate(() => widget.getToken())).toBeNull();
});

test('未点击不能直接验证，脚本 click 和重置后也不能复用交互', async ({ page }) => {
  const requests = [];
  page.on('request', req => { if (req.url().endsWith('/click/v1/verify')) requests.push(req.url()); });
  await page.goto('/test/click');
  expect(await page.evaluate(() => widget.verify().catch(e => e.code))).toBe('CLICK_REQUIRED');
  await page.evaluate(() => document.querySelector('.captcha-host').shadowRoot.querySelector('button').click());
  await expect(page.locator('.feedback')).toContainText('请点击验证按钮');
  await page.evaluate(() => widget.reset());
  expect(await page.evaluate(() => widget.verify().catch(e => e.code))).toBe('CLICK_REQUIRED');
  expect(requests).toHaveLength(0);
});

test('拒绝后直接点按重试，换用新 PoW 且不复用上一次交互', async ({ page }) => {
  const attempts = [];
  await page.route(verifyUrl, route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length === 1) return route.fulfill({ status: 403, json: { code: 'BEHAVIOR_REJECTED', error: '请重试' } });
    return route.fulfill({ json: mockToken });
  });
  await page.goto('/test/click');
  const button = page.locator(widget);
  await button.click({ delay: 60 });
  await expect(page.locator('.feedback')).toHaveText('请重试');
  expect(await page.evaluate(() => widget.getToken())).toBeNull();
  await button.press('Enter');
  await expect(button).toHaveClass(/verified/);
  await expect(page.locator('dialog')).toHaveCount(0);
  expect(attempts).toHaveLength(2);
  expect(attempts[0].pow.prefix).not.toBe(attempts[1].pow.prefix);
  expect(attempts[1].click.pointer).toBe('keyboard');
  expect(attempts[1].trajectory).toBeNull();
});

test('等待期内重置取消提交，快速重复点击只触发一次验证', async ({ page }) => {
  const requests = [];
  await page.route('**/click/v1/pow?*', route => route.fulfill({ json: {
    mode: 'click', minSolveMs: 500, prefix: '0'.repeat(32), bits: 0, expiresInMs: 30000,
  } }));
  await page.route(verifyUrl, route => { requests.push(route.request().url()); return route.fulfill({ json: mockToken }); });
  await page.goto('/test/click');
  const button = page.locator(widget);
  await button.click({ delay: 50 });
  await page.evaluate(() => widget.reset());
  await button.dblclick({ delay: 40 });
  await expect(button).toHaveClass(/verified/);
  expect(requests).toHaveLength(1);
});
