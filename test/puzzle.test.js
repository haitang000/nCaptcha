import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCaptcha, assessChallengeBehavior } from '../src/index.js';
import { decodePng } from '../src/image-codec.js';
import { createSliderPuzzle } from '../src/slider-puzzle.js';
import { configFromEnv } from '../src/server.js';
import { workerConfig } from '../workers/config.js';
import { fixture, ctx, verify, nonceFor, challengeTrajectory } from './helpers.js';

const png = url => decodePng(Buffer.from(url.split(',')[1], 'base64'));
const solve = (f, { id }, extra) => f.captcha.solveChallenge({ ...ctx, id, position: f.answer(id), trajectory: challengeTrajectory, ...extra });

test('缺口和拼图块来自同一处原图，切图不会修改题库或在透明区域留下底图', () => {
  const rgba = Buffer.alloc(256 * 256 * 4, 255);
  for (let i = 0; i < 256 * 256; i++) {
    rgba[4 * i] = i % 256; rgba[4 * i + 1] = i >> 8;
  }
  const original = Buffer.from(rgba);
  const { image, piece, pieceY, answer } = createSliderPuzzle({ w: 256, h: 256, rgba });
  assert.deepEqual(rgba, original);
  const board = decodePng(image), tile = decodePng(piece);
  assert.deepEqual([board.w, board.h, tile.w, tile.h], [256, 160, 48, 48]);
  const pixel = (pic, x, y) => pic.rgba.subarray((y * pic.w + x) * 4, (y * pic.w + x + 1) * 4);
  assert.deepEqual([...pixel(tile, 24, 24)], [answer + 24, pieceY + 48 + 24, 255, 255]);
  assert.notDeepEqual(pixel(board, answer + 24, pieceY + 24), pixel(tile, 24, 24));
  assert.deepEqual([...pixel(board, 0, 0)], [0, 48, 255, 255]);
  assert.deepEqual([...pixel(tile, 0, 0)], [0, 0, 0, 0]);
  for (let i = 0; i < tile.rgba.length; i += 4) {
    if (!tile.rgba[i + 3]) assert.equal(tile.rgba.readUInt32BE(i), 0);
  }
});

test('拼图题只发送题图、拼图块和纵坐标，按原图像素判定，连续答对才签发一次性令牌', async t => {
  const f = fixture({ mode: 'puzzle', challengeRounds: 2, maxChallengesPerIp: 1, tolerance: 30 });
  t.after(f.close);
  const { challenge: first } = await verify(f.captcha, ctx, { mode: 'click' });
  assert.equal(first.mode, 'puzzle');
  assert.equal(first.answer, undefined);
  assert.equal(first.position, undefined);
  assert.equal(png(first.image).w, 256); assert.equal(png(first.piece).w, 48);
  assert.ok(first.pieceY >= 0 && first.pieceY <= 112);
  const x = f.answer(first.id);
  for (const extra of [{ angle: 0 }, { position: undefined, angle: x }, ...[-1, 209, 1.5, null, String(x), Infinity].map(position => ({ position }))]) {
    await assert.rejects(solve(f, first, extra), { code: 'INVALID_INPUT' });
  }
  await assert.rejects(solve(f, first, { action: 'other' }), { code: 'BINDING_MISMATCH' });
  await assert.rejects(solve(f, first, { trajectory: null }), { code: 'BEHAVIOR_REJECTED' });
  await assert.rejects(solve(f, first, { position: x - 5, pointer: 'touch' }), { code: 'POSITION_INCORRECT' });
  const continued = await solve(f, first, { position: x - 4, pointer: 'pen' });
  assert.equal(continued.token, undefined);
  const second = continued.challenge;
  assert.equal(second.round, 2); assert.equal(second.mode, 'puzzle');
  await assert.rejects(solve(f, first), { code: 'CHALLENGE_EXPIRED' });
  const { token } = await solve(f, second);
  assert.ok(token);
  assert.equal(await f.captcha.consumeToken({ ...ctx, token }), true);
  assert.equal(await f.captcha.consumeToken({ ...ctx, token }), false);
});

test('切换模式不会混用拼图和回正的 PoW、题目、令牌', async t => {
  const f = fixture({ mode: 'puzzle' });
  t.after(f.close);
  const pow = await f.captcha.createPow(ctx);
  const { challenge } = await verify(f.captcha);
  const { token } = await solve(f, (await verify(f.captcha)).challenge);
  f.captcha.setMode('strict');
  await assert.rejects(f.captcha.verifyBehavior({ ...ctx, pow: { prefix: pow.prefix, nonce: nonceFor(pow) } }), { code: 'POW_INVALID' });
  await assert.rejects(f.captcha.solveChallenge({ ...ctx, id: challenge.id, angle: -f.answer(challenge.id), trajectory: challengeTrajectory }), { code: 'BINDING_MISMATCH' });
  assert.equal(await f.captcha.consumeToken({ ...ctx, token }), false);
  const rotation = (await verify(f.captcha)).challenge;
  f.captcha.setMode('puzzle');
  await assert.rejects(solve(f, rotation, { position: 100 }), { code: 'BINDING_MISMATCH' });
  assert.ok((await solve(f, challenge)).token);
});

test('拼图键盘记录按直线重放，不能绕过起点、端点或位置校验', () => {
  const keyboard = { startPosition: 0, events: ['End', 'ArrowUp', 'PageDown', 'Enter'].map((key, i) => ({ key, control: 'stage', t: 100 + i * 30 })) };
  const check = extra => assessChallengeBehavior({ pointer: 'keyboard', keyboard, position: 198, ...extra }).passed;
  assert.ok(check({}));
  for (const extra of [{ position: 199 }, { position: 558 }, { angle: 198 }, { keyboard: { ...keyboard, startPosition: 1 } },
    { keyboard: { startAngle: 0, events: keyboard.events } }]) assert.equal(check(extra), false);
});

test('独立服务和 Workers 支持独立的拼图容差与私有题库检查', () => {
  const env = { CAPTCHA_SECRET: 'x'.repeat(32), CAPTCHA_MODE: 'puzzle', CAPTCHA_PUZZLE_TOLERANCE: '3' };
  for (const { options } of [configFromEnv(env), workerConfig(env)]) {
    assert.equal(options.mode, 'puzzle');
    assert.equal(options.puzzleTolerance, 3);
  }
  for (const puzzleTolerance of [0, 11, 2.5]) assert.throws(() => createCaptcha({ puzzleTolerance }), TypeError);
  assert.throws(() => createCaptcha({ mode: 'puzzle', requirePrivateImages: true }), /私有题库/);
});
