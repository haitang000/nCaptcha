import { createCaptcha, createMemoryStore, assessChallengeBehavior, assessRequestContext, type BehaviorAssessment, type CaptchaStore, type TokenResult, type RequestAssessment } from '@haitang000/ncaptcha';
import { createHttpHandler, createExpressMiddleware } from '@haitang000/ncaptcha/http';
import { render, type Widget } from '@haitang000/ncaptcha/client';
const store: CaptchaStore = createMemoryStore();
const engine = createCaptcha({ store, mode: 'strict', powBits: 20 });
const blackboxEngine = createCaptcha({ reputationProvider: 'blackbox', blackbox: { timeoutMs: 2500, cacheTtlMs: 3600000 } });
const blackboxRisk = await blackboxEngine.checkIpReputation({ ip: '8.8.8.8' });
const listed: boolean | undefined = blackboxRisk.listed;
await blackboxEngine.close();
const toggleEngine = createCaptcha({ ipReputationEnabled: true });
await toggleEngine.close();
const riskEngine = createCaptcha({ ipqs: { apiKey: 'server-only', timeoutMs: 2500, blockScore: 90, strictness: 0 } });
const ipRisk = await riskEngine.checkIpReputation({ ip: '8.8.8.8' });
const fraudScore: number | null = ipRisk.fraudScore;
createHttpHandler(riskEngine, { trustedProxies: ['127.0.0.1'], clientIpHeader: 'cf-connecting-ip' });
await riskEngine.close();
createHttpHandler(engine, { secret: 'x'.repeat(32), allowedOrigins: ['https://example.com'] });
createExpressMiddleware(engine);
const widget: Widget = render(document.body, { requestTimeoutMs: 15000, onSuccess(token) { token.toUpperCase(); }, onStateChange(state) { console.log(state); } });
render(document.body, { trigger: '#submit' }).destroy();
render(document.body, { trigger: document.createElement('button') }).destroy();
const context = { ip: '127.0.0.1', action: 'login' };
const puzzle = createCaptcha({ mode: 'puzzle', puzzleTolerance: 4 });
const round = await puzzle.verifyBehavior({ ...context, pow: { prefix: 'a'.repeat(32), nonce: '1' } });
if ('challenge' in round && round.challenge.mode === 'puzzle') {
  const { id, piece, pieceY } = round.challenge;
  piece.toUpperCase(); pieceY.toFixed();
  await puzzle.solveChallenge({ ...context, id, position: 0, pointer: 'keyboard', keyboard: { startPosition: 0, events: [{ key: 'Enter', control: 'stage', t: 100 }] } });
  // @ts-expect-error 拼图位置与回正角度互斥
  await puzzle.solveChallenge({ ...context, id, position: 0, angle: 0 });
}
await puzzle.close();
const clickEngine = createCaptcha({ mode: 'click' });
const clickPow = await clickEngine.createPow(context);
if (clickPow.mode === 'click') {
  const minSolveMs: number | undefined = clickPow.minSolveMs;
  await clickEngine.verifyBehavior({ ...context, pow: { prefix: clickPow.prefix, nonce: '0' },
    click: { pointer: 'keyboard', key: 'Enter', holdMs: 0, elapsedMs: 950, trusted: true, visible: true, webdriver: false } });
}
await clickEngine.close();
const intentEngine = createCaptcha({ requireIntent: true, challengeRateLimit: 10, sessionChallengeRateLimit: 5, intentTtlMs: 600000, requirePrivateImages: true, minPrivateImages: 32, imagesDir: '/private/puzzles' });
const intentBinding = { ...context, sessionId: 'server-session', intentId: 'server-operation' };
const intentResult = await intentEngine.createIntent(intentBinding);
await intentEngine.createPow({ ...context, intent: intentResult.intent });
await intentEngine.consumeToken({ ...intentBinding, token: '0'.repeat(64) });
render(document.body, { intent: async signal => { signal.throwIfAborted(); return intentResult.intent; } });
await intentEngine.close();
const assessment: BehaviorAssessment = assessChallengeBehavior({ angle: 0, pointer: 'keyboard', keyboard: { startAngle: 0, events: [{ key: 'Enter', control: 'range', t: 100 }] } }, { elapsedMs: 200 });
const passed: boolean = assessment.passed;
const metric: number | boolean = assessment.dimensions.keyboard.metrics.events;
const requestAssessment: RequestAssessment = assessRequestContext({ dpr: 1, sw: 1920, sh: 1080, vw: 1200, vh: 800, timeZone: 'UTC', tz: 0, lang: ['en'] },
  { requestHeaders: { 'accept-language': 'en-US' }, nowMs: Date.now(), frequency: { count: 1, burstCount: 1, windowMs: 600000, burstWindowMs: 10000, limit: 60 } });
const riskScore: number = requestAssessment.risk.score;
await engine.createPow({ ...context, hints: { dpr: 1, sw: 1920, sh: 1080, tz: 0, lang: ['en'] }, requestHeaders: { 'user-agent': 'browser' } });
const pow = await engine.createPow(context);
if (pow.agent) {
  const ticket: string = pow.agent.ticket;
  const token: string = pow.agent.token;
  engine.reportAgent({ ...context, ticket, token, source: 'canary-token' }).catch(() => {});
}
const result = await engine.verifyBehavior({ ...context, pow: { prefix: pow.prefix, nonce: '1' } });
if ('token' in result) { const token: TokenResult = result; await engine.consumeToken({ ...context, token: token.token }); }
else await engine.solveChallenge({ ...context, id: result.challenge.id, angle: 0, pointer: 'mouse', trajectory: [{ x: 1, y: 1, t: 0 }, { x: 3, y: 1, t: 50 }, { x: 4, y: 1, t: 120 }] });
await engine.solveChallenge({ ...context, id: 'a'.repeat(32), angle: 0, pointer: 'keyboard', keyboard: { startAngle: 0, events: [{ key: 'Enter', control: 'range', t: 100 }] } });
await store.update<{ count: number }, number>('test', record => ({ value: { count: (record?.count ?? 0) + 1 }, ttlMs: 1000, result: 1 }));
widget.destroy(); await engine.close(); await store.close?.();
