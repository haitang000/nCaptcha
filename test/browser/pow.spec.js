import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';

test('跨域页面使用内联 Worker，不请求远程 Worker 脚本', async ({ page }) => {
  const requests = [];
  page.on('request', request => requests.push(request.url()));
  const issued = page.waitForRequest(request => request.method() === 'POST' && request.url().includes('/captcha/v1/pow'));
  await page.addInitScript(() => {
    window.workerLog = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        const record = { url: String(url), messages: 0, results: 0 };
        window.workerLog.push(record);
        this.addEventListener('message', () => record.results++);
        this.record = record;
      }
      postMessage(...args) { this.record.messages++; return super.postMessage(...args); }
    };
  });
  await page.goto('http://127.0.0.1:18878/test/form');
  expect((await issued).headers()['content-type']).toBe('text/plain');
  await expect.poll(() => page.evaluate(() => workerLog[0]?.results)).toBe(1);
  const workers = await page.evaluate(() => workerLog);
  expect(workers).toHaveLength(1);
  expect(workers[0].url).toMatch(/^blob:/);
  expect(workers[0].messages).toBe(1);
  expect(requests.some(url => url.endsWith('/pow-worker.js'))).toBe(false);
});

test('等待 PoW 参数时并行加载 Worker，重置时释放它', async ({ page }) => {
  await page.goto('/test');
  const script = page.waitForRequest('**/pow-worker.js', { timeout: 5000 });
  await page.evaluate(() => {
    window.terminated = 0;
    window.Worker = class extends Worker {
      terminate() { window.terminated++; super.terminate(); }
    };
    window.widget = Captcha.render('#one', {
      fetch: () => new Promise(() => {}),
    });
    window.pending = widget.verify().catch(error => error.name);
  });
  await script;
  expect(await page.evaluate(async () => {
    widget.reset();
    return [await pending, terminated];
  })).toEqual(['AbortError', 1]);
});

for (const fallback of [false, true]) test(`20 位 PoW ${fallback ? '主线程回退' : 'Worker'} 与原生 SHA-256 一致且被服务端接受`, async ({ page }) => {
  await page.route('**/captcha/v1/pow*', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), bits: 20 } });
  });
  await page.goto('/test');
  const responsePromise = page.waitForResponse(r => r.url().endsWith('/captcha/v1/verify'));
  await page.evaluate(fallback => {
    window.widget = Captcha.render('#one', { apiUrl: '/captcha/v1', action: 'demo', prewarm: false, ...(fallback ? { workerUrl: '/missing-worker.js' } : {}) });
    window.pending = widget.verify();
    pending.catch(() => {});
  }, fallback);
  const response = await responsePromise;
  const { pow } = response.request().postDataJSON();
  expect(crypto.createHash('sha256').update(pow.prefix + pow.nonce).digest().readUInt32BE(0)).toBeLessThan(2 ** 12);
  expect(response.status()).toBe(200);
  await expect(page.locator('dialog[open]')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.evaluate(() => widget.destroy());
});
