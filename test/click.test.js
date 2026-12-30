import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaptcha } from '../src/index.js';
import { assessClickBehavior } from '../src/click.js';
import { configFromEnv } from '../src/server.js';
import { workerConfig } from '../workers/config.js';
import { clickSample, clickHeaders, clickScenarios } from './fixtures/click-scenarios.js';
import { ctx, fixture, nonceFor } from './helpers.js';

const context = { ...ctx, requestHeaders: clickHeaders };
const code = expected => error => error.code === expected;
async function issue(f, sample = clickSample(), input = context) {
  const pow = await f.captcha.createPow({ ...input, hints: sample.hints });
  return { ...input, ...sample, pow: { prefix: pow.prefix, nonce: nonceFor(pow) } };
}

test('单击模式支持 Node 和 Workers，跳过题库，切回图片前校验配置', async t => {
  const env = { CAPTCHA_MODE: 'click', CAPTCHA_SECRET: 'a'.repeat(40), NODE_ENV: 'production' };
  assert.equal(workerConfig(env).options.mode, 'click');
  const captcha = createCaptcha(configFromEnv(env).options);
  t.after(() => captcha.close());
  assert.throws(() => captcha.setMode('strict'), /imagesDir/);
  assert.throws(() => createCaptcha({ mode: 'click', powTtlMs: 1000, minSolveMs: 1000 }), /有效期/);
});

test('单击首次求解期间可并行查询名单，命中后要求更高 PoW 且不扣点击预算', async t => {
  let finish;
  const f = fixture({ mode: 'click', challengeRateLimit: 1, blackbox: {
    fetch: () => new Promise(resolve => { finish = () => resolve(new Response('Y')); }),
  } });
  t.after(() => f.close());
  const sample = clickSample(), publicContext = { ...context, ip: '8.8.8.8' };
  const first = await f.captcha.createPow({ ...publicContext, hints: sample.hints });
  assert.equal(first.bits, 3);
  const rejected = f.captcha.verifyBehavior({ ...publicContext, ...sample, pow: { prefix: first.prefix, nonce: nonceFor(first) } });
  finish();
  await assert.rejects(rejected, code('POW_RETRY'));
  const second = await f.captcha.createPow({ ...publicContext, hints: sample.hints });
  assert.equal(second.bits, 5);
  const result = await f.captcha.verifyBehavior({ ...publicContext, ...sample, pow: { prefix: second.prefix, nonce: nonceFor(second) } });
  assert.match(result.token, /^[a-f0-9]{64}$/);
});

test('单击评测逐项匹配预期，服务端独立执行并隐藏原因', async t => {
  for (const { name, input, headers, expectedPass, reason } of clickScenarios) await t.test(name, async t => {
    const report = assessClickBehavior(input, { requestHeaders: headers });
    assert.equal(report.passed, expectedPass);
    if (reason) assert.ok(report.reasons.includes(reason), report.reasons.join(','));
    const f = fixture({ mode: 'click', challengeRounds: 5 }); t.after(() => f.close());
    const body = await issue(f, input, { ...ctx, requestHeaders: headers });
    if (expectedPass) {
      const result = await f.captcha.verifyBehavior(body);
      assert.equal(result.challenge, undefined);
      assert.match(result.token, /^[a-f0-9]{64}$/);
      assert.equal(await f.captcha.consumeToken({ ...ctx, token: result.token }), true);
      assert.equal(await f.captcha.consumeToken({ ...ctx, token: result.token }), false);
    } else {
      await assert.rejects(f.captcha.verifyBehavior(body), error =>
        error.code === 'BEHAVIOR_REJECTED' && !error.details.reasons);
    }
    assert.ok(![...f.records.keys()].some(key => key.includes(':challenge:')));
    await assert.rejects(f.captcha.verifyBehavior(body), code('POW_INVALID'));
  });
});

test('服务器强制等待并拒绝错用 PoW、未点击、蜜罐和自动化请求头', async t => {
  const f = fixture({ mode: 'click', minSolveMs: 500 }); t.after(() => f.close());
  const sample = clickSample();
  const proof = await f.captcha.createPow({ ...context, hints: sample.hints });
  assert.equal(proof.mode, 'click'); assert.equal(proof.minSolveMs, 500);
  const body = { ...context, ...sample, pow: { prefix: proof.prefix, nonce: nonceFor(proof) } };
  await assert.rejects(f.captcha.verifyBehavior({ ...body, action: 'other' }), code('POW_INVALID'));
  await assert.rejects(f.captcha.verifyBehavior({ ...body, elapsedMs: 99999 }), code('BEHAVIOR_REJECTED'));
  const missing = await issue(f), agent = await issue(f);
  const changed = await issue(f);
  const risky = await issue(f, sample, { ...ctx, requestHeaders: { ...clickHeaders, 'user-agent': 'node' } });
  f.advance(500);
  await assert.rejects(f.captcha.verifyBehavior({ ...missing, click: undefined, mode: 'normal' }), code('BEHAVIOR_REJECTED'));
  await assert.rejects(f.captcha.verifyBehavior({ ...agent, agentSignal: 'agent' }), code('BOT_DETECTED'));
  await assert.rejects(f.captcha.verifyBehavior({ ...changed, requestHeaders: { ...clickHeaders, 'user-agent': 'Mozilla/5.0 different' } }), code('BEHAVIOR_REJECTED'));
  await assert.rejects(f.captcha.verifyBehavior({ ...risky, requestHeaders: clickHeaders }), code('BEHAVIOR_REJECTED'));
  const clean = await issue(f); f.advance(500);
  const { token } = await f.captcha.verifyBehavior(clean);
  await assert.rejects(f.captcha.reportAgent({ ...ctx, ticket: clean.pow.prefix, source: 'fastpass' }), code('BOT_DETECTED'));
  assert.equal(await f.captcha.consumeToken({ ...ctx, token }), false);
});

test('模式由服务端绑定，图片模式不能消费单击令牌或使用单击 PoW', async t => {
  const f = fixture({ mode: 'strict' }); t.after(() => f.close());
  const image = await issue(f);
  assert.ok((await f.captcha.verifyBehavior({ ...image, mode: 'click' })).challenge);
  const pending = await issue(f);
  f.captcha.setMode('click');
  await assert.rejects(f.captcha.verifyBehavior(pending), code('POW_INVALID'));
  const { token } = await f.captcha.verifyBehavior(await issue(f));
  const click = await issue(f);
  f.captcha.setMode('normal');
  assert.equal(await f.captcha.consumeToken({ ...ctx, token }), false);
  await assert.rejects(f.captcha.verifyBehavior(click), code('POW_INVALID'));
});

test('取 PoW 阶段缺失提示或请求与组件不符，提交时补齐信号仍不放行', async t => {
  const f = fixture({ mode: 'click' }); t.after(() => f.close());
  const sample = clickSample();
  for (const previous of [context, { ...ctx, hints: sample.hints, requestHeaders: { ...clickHeaders, 'sec-fetch-dest': 'document' } }]) {
    const pow = await f.captcha.createPow(previous);
    const clean = { ...context, ...sample, pow: { prefix: pow.prefix, nonce: nonceFor(pow) } };
    await assert.rejects(f.captcha.verifyBehavior(clean), code('BEHAVIOR_REJECTED'));
  }
});

test('错用 IP、过期或错误的 PoW 都不能省略验证，并发使用同一令牌只有一次成功', async t => {
  const f = fixture({ mode: 'click', powTtlMs: 500, tokenTtlMs: 500 }); t.after(() => f.close());
  const sample = clickSample();
  const first = await issue(f);
  await assert.rejects(f.captcha.verifyBehavior({ ...first, ip: '127.0.0.2' }), code('POW_INVALID'));
  const { token } = await f.captcha.verifyBehavior(first);
  await assert.rejects(f.captcha.verifyBehavior(first), code('POW_INVALID'));
  const results = await Promise.all(Array.from({ length: 4 }, () => f.captcha.consumeToken({ ...ctx, token })));
  assert.equal(results.filter(Boolean).length, 1);
  const wrong = await f.captcha.createPow({ ...context, hints: sample.hints });
  await assert.rejects(f.captcha.verifyBehavior({ ...context, ...sample, pow: { prefix: wrong.prefix, nonce: nonceFor(wrong, false) } }), code('POW_INVALID'));
  const expired = await issue(f);
  f.advance(500);
  await assert.rejects(f.captcha.verifyBehavior(expired), code('POW_INVALID'));
});

test('同 IP 并发换 PoW 重放相同操作仅签发一次，平移轨迹仍被识别，窗口过期后可用', async t => {
  const f = fixture({ mode: 'click', rateWindowMs: 1000 }); t.after(() => f.close());
  const requests = await Promise.all([issue(f), issue(f)]);
  const results = await Promise.allSettled(requests.map(input => f.captcha.verifyBehavior(input)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'BEHAVIOR_REJECTED');
  const shifted = clickSample();
  shifted.trajectory = shifted.trajectory.map(p => ({ ...p, x: p.x + 3 }));
  shifted.click.elapsedMs += 120;
  await assert.rejects(f.captcha.verifyBehavior(await issue(f, shifted, { ...context, action: 'other' })), code('BEHAVIOR_REJECTED'));
  f.advance(1000);
  assert.ok((await f.captcha.verifyBehavior(await issue(f))).token);
  assert.ok(!JSON.stringify([...f.records.values()]).includes('trajectory'));
});

test('单击令牌遵守业务意图、最短令牌年龄、会话预算和 IP 限额', async t => {
  const f = fixture({ mode: 'click', requireIntent: true, minTokenAgeMs: 100, sessionChallengeRateLimit: 1, challengeRateLimit: 2 });
  t.after(() => f.close());
  const binding = { ...ctx, sessionId: 'session', intentId: 'action1' };
  const bound = async ids => ({ ...context, ...await f.captcha.createIntent(ids) });
  const input = await issue(f, clickSample(), await bound(binding));
  const { token } = await f.captcha.verifyBehavior(input);
  assert.equal(await f.captcha.consumeToken({ ...binding, token }), false);
  f.advance(100);
  assert.equal(await f.captcha.consumeToken({ ...binding, sessionId: 'wrong', token }), false);
  assert.equal(await f.captcha.consumeToken({ ...binding, token }), true);
  await assert.rejects(f.captcha.verifyBehavior(input), code('INTENT_INVALID'));
  for (const sessionId of ['session', 'another']) {
    const another = await bound({ ...binding, intentId: 'action2', sessionId });
    await assert.rejects(f.captcha.verifyBehavior(await issue(f, clickSample('touch'), another)), code('CHALLENGE_RATE_LIMITED'));
  }
});

test('网络高风险和短时突发不能被自然轨迹抵消', async t => {
  const f = fixture({ mode: 'click', rateLimit: 48 }); t.after(() => f.close());
  for (let i = 0; i < 10; i++) await f.captcha.createPow(context);
  await assert.rejects(f.captcha.verifyBehavior(await issue(f)), code('BEHAVIOR_REJECTED'));
  const g = fixture({ mode: 'click', ipqs: { apiKey: 'test-key', fetch: async () => Response.json({ success: true, fraud_score: 90 }) } });
  t.after(() => g.close());
  await assert.rejects(g.captcha.verifyBehavior(await issue(g, clickSample(), { ...context, ip: '8.8.8.8' })), code('BEHAVIOR_REJECTED'));
});
