import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { fileURLToPath } from 'node:url';
import { nonceFor, challengeTrajectory, keyboardForAngle } from '../helpers.js';
import { behaviorScenarios } from '../fixtures/behavior-scenarios.js';
import { clickHeaders, clickSample } from '../fixtures/click-scenarios.js';
import { chromium } from '@playwright/test';
import { rotateByKeyboard } from '../browser/keyboard-helper.js';

const secret = 'workerd-private-secret-at-least-32-characters';
let mf;
const blackboxRequests = [];
before(async () => {
  await import('../../scripts/build-workers.js');
  await build({ entryPoints: ['workers/index.js'], outfile: '.workers/test-bundle.js', bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', external: ['node:*', 'cloudflare:workers'] });
  mf = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, port: 18879, workers: [{ name: 'captcha', modules: true, scriptPath: '.workers/test-bundle.js', compatibilityDate: '2026-10-01',
    durableObjects: { CAPTCHA_STATE: { className: 'CaptchaDurableObject', useSQLite: true } },
    assets: { directory: fileURLToPath(new URL('../../dist/', import.meta.url)), binding: 'ASSETS', run_worker_first: true, routerConfig: { has_user_worker: true } },
    bindings: { CAPTCHA_SECRET: secret, CAPTCHA_IP_REPUTATION_ENABLED: 'true', CAPTCHA_ALLOWED_ORIGINS: 'https://business.example,http://127.0.0.1:18879', CAPTCHA_POW_BITS: '3', CAPTCHA_MIN_SOLVE_MS: '0', CAPTCHA_MIN_TOKEN_AGE_MS: '0', CAPTCHA_CHALLENGE_TRIES: '3', CAPTCHA_CHALLENGE_RATE_LIMIT: '10000' },
    outboundService: request => {
      const url = new URL(request.url);
      assert.equal(url.hostname, 'blackbox.ipinfo.app');
      assert.equal(url.search, '');
      const ip = decodeURIComponent(url.pathname.split('/').at(-1));
      blackboxRequests.push(ip);
      return new Response(ip === '1.1.1.1' ? 'N' : ip === '9.9.9.9' ? 'E' : 'Y');
    },
  }] }), unsafeInspectDurableObjects: true });
  await mf.ready;
});
after(async () => { await mf?.dispose(); });
const get = (path, ip = '192.0.2.1', headers = {}) => mf.dispatchFetch('https://captcha.example' + path, { headers: { 'CF-Connecting-IP': ip, ...headers } });
const post = (path, body, ip = '192.0.2.1', headers = {}) => mf.dispatchFetch('https://captcha.example/captcha/v1' + path, { method: 'POST', headers: { 'CF-Connecting-IP': ip, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

async function startMode(t, mode) {
  const worker = new Miniflare({ ...convertV4MiniflareOptions({ cf: false, workers: [{
    name: mode, modules: true, scriptPath: '.workers/test-bundle.js', compatibilityDate: '2026-10-01',
    durableObjects: { CAPTCHA_STATE: { className: 'CaptchaDurableObject', useSQLite: true } },
    assets: { directory: fileURLToPath(new URL('../../dist/', import.meta.url)), binding: 'ASSETS', run_worker_first: true, routerConfig: { has_user_worker: true } },
    bindings: { CAPTCHA_SECRET: secret, CAPTCHA_MODE: mode, CAPTCHA_POW_BITS: '3', CAPTCHA_MIN_SOLVE_MS: '0', CAPTCHA_MIN_TOKEN_AGE_MS: '0' },
  }] }), unsafeInspectDurableObjects: true });
  t.after(() => worker.dispose());
  await worker.ready;
  const ip = '192.0.2.200';
  const send = (path, body, headers) => worker.dispatchFetch('https://captcha.example/captcha/v1/' + path, {
    method: 'POST', headers: { 'CF-Connecting-IP': ip, 'Content-Type': 'application/json', ...clickHeaders, ...headers },
    body: JSON.stringify(body),
  });
  return { worker, ip, send };
}

test('Workers 拼图模式支持跨 DO 重建的连续两题和一次性核验', async t => {
  const { worker, ip, send } = await startMode(t, 'puzzle');
  const proof = await (await send('pow', {})).json();
  let result = await (await send('verify', { pow: { prefix: proof.prefix, nonce: nonceFor(proof) } })).json();
  for (const round of [1, 2]) {
    const { challenge } = result;
    assert.equal(challenge.mode, 'puzzle');
    assert.equal(challenge.round, round);
    assert.match(challenge.piece, /^data:image\/png;base64,/);
    assert.equal(challenge.answer, undefined);
    await worker.unsafeEvictDurableObject('puzzle', 'CaptchaDurableObject', { name: ip });
    const db = await worker.unsafeGetDurableObjectStorage('puzzle', 'CaptchaDurableObject', { name: ip });
    const [row] = await db.exec('SELECT value FROM captcha_state WHERE key = ?', 'captcha:challenge:' + challenge.id);
    result = await (await send('challenge', { id: challenge.id, position: JSON.parse(row.value).answer, trajectory: challengeTrajectory })).json();
  }
  const consume = async () => (await send('siteverify', { ip, token: result.token }, { Authorization: 'Bearer ' + secret })).json();
  assert.deepEqual(await consume(), { success: true });
  assert.deepEqual(await consume(), { success: false });
});

test('Workers 单击模式跨 DO 重建保留 PoW、行为去重和一次性令牌', async t => {
  const { worker, ip, send } = await startMode(t, 'click');
  const sample = clickSample();
  const issueClick = async () => {
    const proof = await (await send('pow', { hints: sample.hints })).json();
    assert.equal(proof.mode, 'click');
    return { ...sample, pow: { prefix: proof.prefix, nonce: nonceFor(proof) } };
  };
  const first = await issueClick();
  await worker.unsafeEvictDurableObject('click', 'CaptchaDurableObject', { name: ip });
  const result = await (await send('verify', first)).json();
  assert.ok(result.token); assert.equal(result.challenge, undefined);
  await worker.unsafeEvictDurableObject('click', 'CaptchaDurableObject', { name: ip });
  assert.equal((await send('verify', await issueClick())).status, 403);
  const consume = async () => (await send('siteverify', { ip, token: result.token }, { Authorization: 'Bearer ' + secret })).json();
  assert.deepEqual(await consume(), { success: true });
  assert.deepEqual(await consume(), { success: false });
});

test('真实 Workers POST PoW 使用可信请求头和持久频率，环境报告跨 DO 重建保留', async () => {
  const ip = '192.0.2.201';
  const response = await post('/pow', { action: 'login', hints: { dpr: 1, sw: 1920, sh: 1080, vw: 1000, vh: 800, timeZone: 'UTC', tz: 0, lang: ['zh-CN'] },
    requestHeaders: { 'user-agent': 'Mozilla/5.0', 'accept-language': 'zh' }, frequency: { count: 0 } }, ip, { 'User-Agent': 'curl/8', 'Accept-Language': 'de' });
  assert.equal(response.status, 200);
  const pow = await response.json(); assert.equal(pow.bits, 4); assert.equal(pow.requestAssessment, undefined);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  const db = await dbFor(ip);
  const [row] = await db.exec('SELECT value FROM captcha_state WHERE key = ?', 'captcha:pow:' + pow.prefix);
  const record = JSON.parse(row.value);
  assert.equal(record.requestAssessment.dimensions.timezone.metrics.offsetConsistent, true);
  assert.equal(record.requestAssessment.dimensions.frequency.metrics.count, 1);
  assert.ok(record.requestAssessment.risk.signals.includes('LANGUAGE_MISMATCH'));
  const next = await (await get('/captcha/v1/pow?action=login', ip)).json();
  const [nextRow] = await db.exec('SELECT value FROM captcha_state WHERE key = ?', 'captcha:pow:' + next.prefix);
  assert.equal(JSON.parse(nextRow.value).requestAssessment.dimensions.frequency.metrics.count, 2);
});

test('真实 Workers 无 Key 查询 Blackbox，提高 PoW 并持久缓存；查询接口仍需要后端密钥', async () => {
  const ip = '8.8.4.4';
  const pow = await (await get('/captcha/v1/pow?action=login', ip)).json();
  assert.equal(pow.bits, 5);
  const result = await solve(ip);
  assert.ok(result.token);
  assert.equal(blackboxRequests.filter(value => value === ip).length, 1);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  assert.equal((await post('/reputation', { ip })).status, 401);
  const lookup = await post('/reputation', { ip }, '203.0.113.99', { Authorization: `Bearer ${secret}` });
  assert.equal(lookup.status, 200);
  const data = await lookup.json();
  assert.equal(data.status, 'ok'); assert.equal(data.provider, 'blackbox'); assert.equal(data.listed, true);
  assert.equal(data.fraudScore, null); assert.equal(data.proxy, undefined);
  assert.equal(blackboxRequests.filter(value => value === ip).length, 1);
  const consumed = await post('/siteverify', { ip, action: 'login', token: result.token }, '203.0.113.99', { Authorization: `Bearer ${secret}` });
  assert.equal((await consumed.json()).success, true);
  const unlisted = await get('/captcha/v1/pow', '1.1.1.1');
  assert.equal(unlisted.status, 200); assert.equal((await unlisted.json()).bits, 3);
  const unavailable = await get('/captcha/v1/pow', '9.9.9.9');
  assert.equal(unavailable.status, 200); assert.equal((await unavailable.json()).bits, 3);
  const failedLookup = await (await post('/reputation', { ip: '9.9.9.9' }, '203.0.113.99', { Authorization: `Bearer ${secret}` })).json();
  assert.equal(failedLookup.status, 'unavailable'); assert.equal(failedLookup.listed, undefined);
  const ipv6 = await get('/captcha/v1/pow', '240.1.2.3', { 'CF-Connecting-IPv6': '2001:4860:4860::8844' });
  assert.equal(ipv6.status, 200); assert.equal((await ipv6.json()).bits, 5);
  assert.ok(blackboxRequests.includes('2001:4860:4860::8844'));
});
async function issue(ip, action = 'login') {
  const powResponse = await get('/captcha/v1/pow?action=' + action, ip);
  assert.equal(powResponse.status, 200, await powResponse.clone().text());
  const pow = await powResponse.json();
  const response = await post('/verify', { action, pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }, ip);
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).challenge;
}
async function dbFor(ip) { return mf.unsafeGetDurableObjectStorage('captcha', 'CaptchaDurableObject', { name: ip }); }
async function challengeAnswer(ip, id) {
  const db = await dbFor(ip);
  const [row] = await db.exec('SELECT value FROM captcha_state WHERE key = ?', 'captcha:challenge:' + id);
  return -JSON.parse(row.value).answer;
}
async function submitAnswer(ip, context, challenge) {
  const angle = await challengeAnswer(ip, challenge.id);
  const response = await post('/challenge', { ...context, id: challenge.id, angle, trajectory: challengeTrajectory }, ip);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
async function solve(ip, action = 'login', challenge = undefined) {
  let result = { challenge: challenge ?? await issue(ip, action) };
  while (result.challenge) result = await submitAnswer(ip, { action }, result.challenge);
  return result;
}

test('真实 Workers 意图贯穿 PoW、图片和 Token，DO 重建仍核对会话且拒绝重放', async () => {
  const ip = '192.0.2.220', auth = { Authorization: `Bearer ${secret}` };
  const binding = { ip, action: 'login', sessionId: 'worker-server-session', intentId: 'worker-server-operation' };
  assert.equal((await post('/intent', binding, ip)).status, 401);
  assert.equal((await post('/intent', binding, ip, { ...auth, Origin: 'https://business.example' })).status, 403);
  const { intent } = await (await post('/intent', binding, ip, auth)).json();
  const publicContext = { action: binding.action, intent };
  const pow = await (await post('/pow', publicContext, ip)).json();
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  const { challenge } = await (await post('/verify', { ...publicContext, pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }, ip)).json();
  const first = await submitAnswer(ip, publicContext, challenge);
  assert.equal(first.token, undefined);
  assert.equal(first.challenge.round, 2);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  const { token } = await submitAnswer(ip, publicContext, first.challenge);
  assert.ok(token);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  assert.deepEqual(await (await post('/siteverify', { ...binding, token, sessionId: 'wrong-session' }, ip, auth)).json(), { success: false });
  assert.deepEqual(await (await post('/siteverify', { ...binding, token }, ip, auth)).json(), { success: true });
  assert.deepEqual(await (await post('/siteverify', { ...binding, token }, ip, auth)).json(), { success: false });
  assert.equal((await post('/pow', publicContext, ip)).status, 403);
});

test('Workers 强制意图时拒绝无凭据请求，强制私有模式时拒绝演示构建', async () => {
  for (const [flag, expectedStatus, expectedCode] of [['CAPTCHA_REQUIRE_INTENT', 403, 'INTENT_REQUIRED'], ['CAPTCHA_REQUIRE_PRIVATE_IMAGES', 500, 'INTERNAL_ERROR']]) {
    const hardened = new Miniflare(convertV4MiniflareOptions({ cf: false, workers: [{ name: 'hardened', modules: true, scriptPath: '.workers/test-bundle.js', compatibilityDate: '2026-10-01',
      durableObjects: { CAPTCHA_STATE: { className: 'CaptchaDurableObject', useSQLite: true } },
      assets: { directory: fileURLToPath(new URL('../../dist/', import.meta.url)), binding: 'ASSETS', run_worker_first: true, routerConfig: { has_user_worker: true } },
      bindings: { CAPTCHA_SECRET: secret, CAPTCHA_IP_REPUTATION_PROVIDER: 'off', [flag]: 'true' },
    }] }));
    try {
      const response = await hardened.dispatchFetch('https://captcha.example/captcha/v1/pow', { headers: { 'CF-Connecting-IP': '192.0.2.240' } });
      assert.equal(response.status, expectedStatus);
      const result = await response.json(); assert.equal(result.code, expectedCode); assert.equal(result.token, undefined); assert.equal(result.prefix, undefined);
    } finally { await hardened.dispose(); }
  }
});

test('真实 workerd 的 PoW 和图片挑战阶段均拒绝 agent 蜜罐并消费本轮凭证', async () => {
  const ip = '192.0.2.40';
  const pow = await (await get('/captcha/v1/pow?action=login', ip)).json();
  const input = { action: 'login', pow: { prefix: pow.prefix, nonce: nonceFor(pow) } };
  const response = await post('/verify', { ...input, agentSignal: 'automated-agent' }, ip);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: 'BOT_DETECTED', bot: true, error: '已检测到自动化代理，验证被拒绝' });
  assert.equal((await (await post('/verify', input, ip)).json()).code, 'POW_INVALID');
  const challenge = await issue(ip);
  const rejected = await post('/challenge', { action: 'login', id: challenge.id, angle: 0, agentSignal: 'automated-agent' }, ip);
  assert.equal(rejected.status, 403); assert.equal((await rejected.json()).bot, true);
  const replay = await post('/challenge', { action: 'login', id: challenge.id, angle: 0 }, ip);
  assert.equal((await replay.json()).code, 'CHALLENGE_EXPIRED');
});

test('真实 workerd 的 ABCD 来源可识别，假令牌在 Durable Object 重建后仍使同轮真令牌失效', async () => {
  const ip = '192.0.2.41';
  for (const source of ['fastpass', 'compat-event', 'fallback-api']) {
    const pow = await (await get('/captcha/v1/pow?action=login', ip)).json();
    assert.equal((await get('/captcha/v1/compat', ip)).status, 404);
    const response = await post('/compat', { action: 'login', ticket: pow.agent.ticket, source }, ip);
    assert.equal(response.status, 403); assert.equal((await response.json()).source, source);
    const replay = await post('/verify', { action: 'login', pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }, ip);
    assert.equal((await replay.json()).code, 'BOT_DETECTED');
  }
  const challenge = await issue(ip);
  const solved = await solve(ip, 'login', challenge);
  assert.ok(solved.token);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  const auth = { Authorization: `Bearer ${secret}` };
  const canary = await post('/siteverify', { ip, action: 'login', token: challenge.agent.token }, '203.0.113.99', auth);
  assert.deepEqual(await canary.json(), { success: false });
  const genuine = await post('/siteverify', { ip, action: 'login', token: solved.token }, '203.0.113.99', auth);
  assert.deepEqual(await genuine.json(), { success: false });
  const reported = await post('/compat', { action: 'login', ticket: challenge.agent.ticket, source: 'fallback-api' }, ip);
  assert.equal((await reported.json()).source, 'canary-token');
});
test('真实 workerd 严格挑战、图片 PNG、原子并发消费和重放', async () => {
  const ip = '192.0.2.1';
  const challenge = await issue(ip);
  const png = Buffer.from(challenge.image.split(',')[1], 'base64');
  assert.equal(png.subarray(1, 4).toString(), 'PNG'); assert.equal(challenge.answer, undefined);
  await post('/cancel', { action: 'login', id: challenge.id }, ip);
  const result = await solve(ip);
  const responses = await Promise.all(Array.from({ length: 12 }, () => post('/siteverify', { token: result.token, ip, action: 'login' }, '203.0.113.99', { Authorization: `Bearer ${secret}` })));
  const verdicts = await Promise.all(responses.map(r => r.json()));
  assert.equal(verdicts.filter(r => r.success).length, 1);
});

test('Workers 使用同一多维评测，拒绝抖动采样恒速与混合键盘掩盖轨迹', async () => {
  for (const [i, id] of ['jitter-speed', 'mixed-bypass'].entries()) {
    const ip = `192.0.2.${22 + i}`, challenge = await issue(ip);
    const row = (await (await dbFor(ip)).exec('SELECT value FROM captcha_state WHERE key = ?', 'captcha:challenge:' + challenge.id))[0];
    const angle = -JSON.parse(row.value).answer;
    const scenario = behaviorScenarios.find(s => s.id === id);
    await new Promise(resolve => setTimeout(resolve, 500));
    const response = await post('/challenge', { ...scenario.input, id: challenge.id, action: 'login', angle, keyboard: keyboardForAngle(angle) }, ip);
    assert.equal(response.status, 400);
    const error = await response.json();
    assert.equal(error.code, 'BEHAVIOR_REJECTED'); assert.equal(error.triesRemaining, 2);
    assert.equal(error.dimensions, undefined);
    const retry = await post('/challenge', { id: challenge.id, action: 'login', angle, trajectory: challengeTrajectory }, ip);
    assert.equal(retry.status, 200); assert.equal((await retry.json()).challenge.round, 2);
  }
});
test('真实 Durable Object 驱逐/重建后仍保留令牌；过期状态不通过', async () => {
  const ip = '192.0.2.2';
  const result = await solve(ip);
  await mf.unsafeEvictDurableObject('captcha', 'CaptchaDurableObject', { name: ip });
  const response = await post('/siteverify', { token: result.token, ip, action: 'login' }, '203.0.113.99', { Authorization: `Bearer ${secret}` });
  assert.equal((await response.json()).success, true);
  const expired = await solve(ip);
  await (await dbFor(ip)).exec('UPDATE captcha_state SET expires_at = 0 WHERE key = ?', 'captcha:token:' + expired.token);
  assert.equal((await (await post('/siteverify', { token: expired.token, ip, action: 'login' }, ip, { Authorization: `Bearer ${secret}` })).json()).success, false);
});
test('按 IP 隔离挑战限额、独立取消、用途和 IP 绑定', async () => {
  const ip = '192.0.2.3';
  const a = await issue(ip), b = await issue(ip), c = await issue(ip);
  const pow = await (await get('/captcha/v1/pow?action=login', ip)).json();
  const limited = await post('/verify', { action: 'login', pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }, ip);
  assert.equal(limited.status, 429); assert.equal((await limited.json()).code, 'CHALLENGE_LIMIT');
  assert.equal((await (await post('/cancel', { action: 'login', id: a.id }, ip)).json()).cancelled, true);
  const db = await dbFor(ip);
  assert.equal((await db.exec('SELECT key FROM captcha_state WHERE key IN (?, ?)', 'captcha:challenge:' + b.id, 'captcha:challenge:' + c.id)).length, 2);
  assert.ok((await issue('192.0.2.4')).id);
  await post('/cancel', { action: 'login', id: b.id }, ip); await post('/cancel', { action: 'login', id: c.id }, ip);
  const result = await solve(ip);
  const auth = { Authorization: `Bearer ${secret}` };
  assert.equal((await (await post('/siteverify', { token: result.token, ip: '192.0.2.5', action: 'login' }, ip, auth)).json()).success, false);
  assert.equal((await (await post('/siteverify', { token: result.token, ip, action: 'register' }, ip, auth)).json()).success, false);
});
test('Worker 来源、secret、资源白名单和 IP 伪造防护', async () => {
  const health = await get('/health'); assert.equal(health.status, 200, await health.clone().text());
  assert.equal((await get('/captcha/v1/pow', '192.0.2.6', { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/siteverify', { ip: '192.0.2.6', token: 'x' })).status, 401);
  assert.equal((await post('/siteverify', { ip: '192.0.2.6', token: 'x' }, '192.0.2.6', { Origin: 'https://business.example', Authorization: `Bearer ${secret}` })).status, 403);
  for (const file of ['captcha.js', 'captcha.esm.js', 'captcha.css', 'pow-worker.js']) {
    const response = await get('/captcha/assets/' + file);
    assert.equal(response.status, 200); assert.ok(!(await response.text()).includes(secret));
  }
  assert.equal((await get('/captcha/assets/puzzles.js')).status, 404);
  assert.equal((await get('/.workers/puzzles.js')).status, 404);
  const ip = '192.0.2.6', pow = await (await get('/captcha/v1/pow?action=login', ip)).json();
  const wrong = await post('/verify', { ip, action: 'login', pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }, '192.0.2.7', { 'X-Forwarded-For': ip });
  assert.equal(wrong.status, 400); assert.equal((await wrong.json()).code, 'POW_INVALID');
});
test('workerd 持久存储上的每 IP 限流原子执行', async () => {
  const responses = await Promise.all(Array.from({ length: 61 }, () => get('/captcha/v1/pow', '192.0.2.8')));
  assert.equal(responses.filter(response => response.status === 200).length, 60);
  assert.equal(responses.filter(response => response.status === 429).length, 1);
  assert.equal((await get('/captcha/v1/pow', '192.0.2.9')).status, 200);
});

test('Workers 按规范化 IPv6 定位同一个 Durable Object，等价地址不能分摊限流', async () => {
  const variants = ['2001:db8::1', '2001:0DB8:0000:0000:0000:0000:0000:0001'];
  const responses = await Promise.all(Array.from({ length: 61 }, (_, i) => get('/captcha/v1/pow', variants[i % 2])));
  assert.equal(responses.filter(response => response.status === 200).length, 60);
  assert.equal(responses.filter(response => response.status === 429).length, 1);
});

test('Workers 不再提供 Demo 页面与公开核验入口，业务令牌仍通过密钥接口消费', async () => {
  for (const path of ['/', '/landing/styles.css', '/landing/app.js', '/landing/favicon.svg', '/examples', '/module', '/test/form']) {
    const response = await get(path); assert.equal(response.status, 404, path);
  }
  const ip = '192.0.2.20';
  const business = await solve(ip, 'register');
  for (const method of ['GET', 'HEAD', 'POST']) {
    const response = await mf.dispatchFetch('https://captcha.example/demo/verify', {
      method, headers: { 'CF-Connecting-IP': ip, 'Content-Type': 'application/json', Origin: 'https://captcha.example' },
      ...(method === 'POST' ? { body: JSON.stringify({ token: business.token }) } : {}),
    });
    assert.equal(response.status, 404, method);
  }
  const businessCheck = await post('/siteverify', { token: business.token, ip, action: 'register' }, ip, { Authorization: `Bearer ${secret}` });
  assert.equal((await businessCheck.json()).success, true);
});
test('浏览器从真实 Workers 加载 UI，连续两题后才由业务后端消费令牌', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:18879/health');
    await page.evaluate(async () => {
      document.body.innerHTML = '<main id="captcha"></main>';
      const { render } = await import('/captcha/assets/captcha.esm.js');
      window.widget = render('#captcha', { action: 'browser', prewarm: false });
    });
    const verified = page.waitForResponse(response => response.url().endsWith('/captcha/v1/verify'));
    await page.evaluate(() => { window.promise = widget.verify(); window.promise.then(token => { window.token = token; }, error => { window.failure = error.message; }); });
    const response = await verified;
    assert.equal(response.status(), 200, await response.text());
    const { challenge } = await response.json();
    const range = page.locator('input[type=range]');
    const continued = page.waitForResponse(response => response.url().endsWith('/captcha/v1/challenge') && response.status() === 200);
    await rotateByKeyboard(range, (360 + await challengeAnswer('127.0.0.1', challenge.id)) % 360);
    const first = await (await continued).json();
    assert.equal(first.token, undefined);
    await page.getByText('安全验证 · 第 2 / 2 题').waitFor();
    assert.equal(await page.evaluate(() => widget.getToken()), null);
    await rotateByKeyboard(range, (360 + await challengeAnswer('127.0.0.1', first.challenge.id)) % 360);
    await page.waitForFunction(() => !!window.token);
    const token = await page.evaluate(() => widget.getToken());
    assert.equal((await (await post('/siteverify', { token, ip: '127.0.0.1', action: 'browser' }, '203.0.113.99', { Authorization: `Bearer ${secret}` })).json()).success, true);
    await page.evaluate(() => widget.destroy());
    assert.equal(await page.locator('.widget').count(), 0); assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
