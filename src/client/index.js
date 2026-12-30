import { createTracking, createChallengeTracking, createClickTracking } from './tracking.js';
import { isSliderKey, keyboardValue } from './keyboard.js';
import { createChallengeView, validChallenge } from './challenge-view.js';
import { showLoading, expandChallenge, shakeDialog } from './launch.js';
import { startPowWorker, stopPowWorker, solvePow, delay, abortError } from './pow.js';
import { createAgentTrap } from './agent-trap.js';

const defaultAssets = new URL('./', import.meta.url).href;
const checkmark = '<svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="4 12 9 17 20 6"/></svg>';
const cross = '<svg viewBox="0 0 24 24" aria-hidden="true"><path pathLength="48" d="M5 5L19 19M19 5L5 19"/></svg>';
export class CaptchaClientError extends Error {
  constructor(message, code = 'CLIENT_ERROR', details = {}) { super(message); this.name = 'CaptchaClientError'; this.code = code; Object.assign(this, details); }
}
export function render(container, options = {}) {
  if (typeof container === 'string') container = document.querySelector(container);
  if (!(container instanceof HTMLElement)) throw new TypeError('container 必须为元素或有效选择器');
  const apiUrl = new URL(options.apiUrl ?? '/captcha/v1', document.baseURI).href.replace(/\/$/, '');
  const assets = new URL(options.assetBaseUrl ?? defaultAssets, document.baseURI).href.replace(/\/?$/, '/');
  const workerUrl = options.workerUrl ?? new URL('pow-worker.js', assets).href;
  const inlineWorker = typeof __NCAPTCHA_POW_WORKER_SOURCE__ === 'string'
    && options.workerUrl === undefined && new URL(workerUrl).origin !== new URL(document.baseURI).origin
    ? __NCAPTCHA_POW_WORKER_SOURCE__ : '';
  const action = options.action ?? 'default';
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(action)) throw new TypeError('action 格式不正确');
  const validIntent = value => typeof value === 'string' && /^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value);
  if (options.intent !== undefined && typeof options.intent !== 'function' && !validIntent(options.intent)) throw new TypeError('intent 必须为后端签发的验证凭据或获取凭据的函数');
  const requestTimeoutMs = options.requestTimeoutMs ?? 15000;
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 2147483647) throw new TypeError('requestTimeoutMs 必须为 1–2147483647 的整数');
  const form = typeof options.form === 'string' ? document.querySelector(options.form) : options.form;
  if (form && !(form instanceof HTMLFormElement)) throw new TypeError('form 必须为表单元素或选择器');
  const trigger = typeof options.trigger === 'string' ? document.querySelector(options.trigger) : options.trigger;
  if (options.trigger !== undefined && (!(trigger instanceof HTMLButtonElement || trigger instanceof HTMLInputElement)
    || !['button', 'submit'].includes(trigger.type))) throw new TypeError('trigger 必须指向普通按钮或提交按钮');
  const originalBusy = trigger?.getAttribute('aria-busy');
  const host = document.createElement('span');
  host.className = 'captcha-host';
  const root = host.attachShadow({ mode: 'open' });
  const widget = '<button type="button" class="widget" aria-pressed="false"><span class="mark" aria-hidden="true"></span><span class="label" aria-live="polite">我不是机器人</span></button>';
  root.innerHTML = (trigger ? '' : widget) + '<span class="feedback" role="status"></span>';
  const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = new URL('captcha.css', assets).href; root.prepend(css);
  container.append(host);
  const button = trigger ?? root.querySelector('button'), label = root.querySelector('.label'), mark = root.querySelector('.mark'), feedback = root.querySelector('.feedback');
  const tracking = createTracking(button, form);
  const lifetime = new AbortController();
  const clicks = createClickTracking(button, lifetime.signal);
  let controller = new AbortController(), task = null, prepared = null, proofTask = null, reportTask = null, token = null, expiresAt = 0, expiryTimer = null, dialog = null, cancelPuzzle = null, challengeId = null, destroyed = false;
  let activeIntent, clickMode = false;
  const notify = (name, ...args) => { try { options[name]?.(...args); } catch (err) { console.error('[captcha] 回调异常', err); } };
  const motion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const agentSignal = createAgentTrap(host, lifetime.signal, () => {
    clearTimeout(expiryTimer); expiryTimer = null; token = null; expiresAt = 0;
    state('error', '已标记为机器人', '已检测到自动化代理，验证被拒绝');
  }, { apiUrl, action, onActivate: activateAgent, getIntent: () => activeIntent });
  function state(value, text, error = '') {
    if (destroyed) return;
    feedback.textContent = error;
    if (trigger) {
      if (value === 'loading') trigger.setAttribute('aria-busy', 'true');
      else if (originalBusy == null) trigger.removeAttribute('aria-busy');
      else trigger.setAttribute('aria-busy', originalBusy);
      notify('onStateChange', value);
      return;
    }
    const from = button.getBoundingClientRect().width;
    button.className = `widget ${value}`; label.textContent = text;
    button.setAttribute('aria-pressed', String(value === 'verified'));
    button.setAttribute('aria-busy', String(value === 'loading'));
    mark.innerHTML = value === 'verified' ? checkmark : value === 'loading' ? '<span class="dots"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></span>' : '';
    if (motion() && button.animate) {
      button.animate([{ width: `${from}px` }, { width: `${button.getBoundingClientRect().width}px` }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
      label.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160 });
    }
    notify('onStateChange', value);
  }
  async function request(path, body, signal = controller.signal, timeoutMs = requestTimeoutMs) {
    if (signal.aborted) throw abortError();
    const started = performance.now();
    const transport = new AbortController();
    let timer, onAbort;
    const interrupted = new Promise((_, reject) => {
      // 先确定错误，再取消传输，避免 fetch 的 AbortError 覆盖请求超时。
      const stop = error => { reject(error); transport.abort(); };
      onAbort = () => stop(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => stop(new CaptchaClientError('验证请求超时，请重试', 'REQUEST_TIMEOUT')), timeoutMs);
    });
    try {
      const pending = (async () => {
        const agent = body !== undefined && ['/verify', '/challenge'].includes(path) ? agentSignal() : '';
        const payload = body === undefined ? undefined : JSON.stringify({ ...body, ...(agent ? { agentSignal: agent } : {}), ...(activeIntent ? { intent: activeIntent } : {}), action });
        const send = contentType => (options.fetch ?? fetch)(apiUrl + path, { method: body === undefined ? 'GET' : 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: transport.signal,
          headers: body === undefined ? undefined : { 'Content-Type': contentType }, body: payload });
        let response = await send('text/plain');
        let data = await response.json();
        // 旧版服务只接受 application/json；升级过渡期仅在这种情况下增加一次兼容请求。
        if (body !== undefined && response.status === 415 && data.code === 'CONTENT_TYPE') {
          response = await send('application/json');
          data = await response.json();
        }
        if (!response.ok) {
          if (!transport.signal.aborted && data.code === 'BOT_DETECTED') agentSignal.detect(data.source ?? 'automated-agent');
          throw new CaptchaClientError(data.error || '验证请求失败', data.code, { status: response.status, triesRemaining: data.triesRemaining, retryAfterMs: data.retryAfterMs, bot: data.bot, source: data.source });
        }
        return { ...data, roundTripMs: performance.now() - started };
      })();
      // 自定义 fetch 或响应体实现即使忽略 abort，也不能阻塞验证或接管后续任务。
      return await Promise.race([interrupted, pending]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }
  function prepareToken(result) {
    if (typeof result.token !== 'string' || !/^[a-f0-9]{64}$/.test(result.token) || !Number.isFinite(result.expiresInMs) || result.expiresInMs <= 0 || !Number.isFinite(result.usableAfterMs) || result.usableAfterMs < 0) throw new CaptchaClientError('服务端返回了不正确的令牌');
    if (result.agent) agentSignal.update(result.agent);
    const receivedAt = performance.now();
    return { ...result, tokenExpiresAt: receivedAt + result.expiresInMs - (result.roundTripMs ?? 0), tokenUsableAt: receivedAt + result.usableAfterMs };
  }
  function prepareProof(signal = controller.signal) {
    if (prepared && prepared.deadline > performance.now() + 1000) return Promise.resolve(prepared.pow);
    if (proofTask) return proofTask;
    const job = (async () => {
      if (options.intent !== undefined && !activeIntent) {
        const transport = new AbortController();
        let timer, aborted;
        const interrupted = new Promise((_, reject) => {
          const stop = error => { reject(error); transport.abort(); };
          aborted = () => stop(abortError());
          signal.addEventListener('abort', aborted, { once: true });
          timer = setTimeout(() => stop(new CaptchaClientError('获取业务验证凭据超时，请重试', 'REQUEST_TIMEOUT')), requestTimeoutMs);
          if (signal.aborted) aborted();
        });
        try {
          const intent = await Promise.race([interrupted, Promise.resolve().then(() => typeof options.intent === 'function' ? options.intent(transport.signal) : options.intent)]);
          if (signal.aborted) throw abortError();
          if (!validIntent(intent)) throw new CaptchaClientError('业务后端返回了不正确的验证凭据', 'INTENT_INVALID');
          activeIntent = intent;
        } finally { clearTimeout(timer); signal.removeEventListener('abort', aborted); }
      }
      const pending = startPowWorker(workerUrl, inlineWorker);
      try {
        const proof = await request(`/pow?action=${encodeURIComponent(action)}`, { hints: tracking.getHints() }, signal);
        if (signal.aborted) throw abortError();
        agentSignal.update(proof.agent);
        const deadline = performance.now() + proof.expiresInMs - proof.roundTripMs;
        const click = proof.mode === 'click';
        if (click && (!Number.isInteger(proof.minSolveMs) || proof.minSolveMs < 0 || proof.minSolveMs >= proof.expiresInMs)) throw new CaptchaClientError('单击验证参数无效');
        clickMode = click;
        const readyAt = click ? performance.now() + proof.minSolveMs : 0;
        const nonce = await solvePow({ ...proof, expiresInMs: Math.max(1, deadline - performance.now()) }, pending?.worker, signal);
        if (signal.aborted) throw abortError();
        prepared = { pow: { prefix: proof.prefix, nonce }, deadline, click, readyAt };
        return prepared.pow;
      } finally { stopPowWorker(pending); }
    })();
    proofTask = job;
    void job.finally(() => { if (proofTask === job) proofTask = null; }).catch(() => {});
    return job;
  }
  function releaseChallenge(id) { if (id) void request('/cancel', { id }, AbortSignal.timeout(3000), 3000).catch(() => {}); }
  function activateAgent(source) {
    if (destroyed || reportTask) return;
    const signal = controller.signal;
    const job = (async () => {
      try {
        let round = agentSignal.current();
        if (!round) { await prepareProof(signal); round = agentSignal.current(); }
        if (signal.aborted) throw abortError();
        if (round) await request('/compat', { ticket: round.ticket, source }, signal);
        else await request('/verify', { pow: await prepareProof(signal) }, signal);
      } catch (error) {
        if (signal.aborted) return;
        state('error', '已标记为机器人', error.message);
        if (task) cancelPuzzle?.(error);
        else notify('onError', error);
      }
    })();
    reportTask = job;
    void job.finally(() => { if (reportTask === job) reportTask = null; }).catch(() => {});
  }
  function puzzle(challenge, signal, loading) {
    return new Promise((resolve, reject) => {
      const sliding = challenge?.mode === 'puzzle';
      const invalidChallenge = () => new CaptchaClientError('服务端返回了不正确的图片挑战');
      if (!validChallenge(challenge, sliding)) { reject(invalidChallenge()); return; }
      challengeId = challenge.id;
      agentSignal.update(challenge.agent);
      const dlg = loading ? loading.take() : document.createElement('dialog'); dialog = dlg;
      const from = loading && motion() ? dlg.getBoundingClientRect() : null;
      const view = createChallengeView(dlg, sliding);
      const { stage, range, eyebrow, errEl, refresh, viewport } = view;
      if (!dlg.open) root.append(dlg);
      const showProgress = () => {
        eyebrow.textContent = Number.isInteger(challenge.round) && Number.isInteger(challenge.rounds) && challenge.rounds > 1
          ? `安全验证 · 第 ${challenge.round} / ${challenge.rounds} 题` : '请进行安全验证';
      };
      showProgress();
      view.setImage(challenge);
      const challengeTracking = createChallengeTracking(dlg, sliding);
      let drag = null, rangeDrag = null, settled = false, submitting = false, keyboardAdjusting = false, rangeCancelled = false;
      const events = new AbortController();
      const listen = (el, type, fn) => el.addEventListener(type, fn, { signal: events.signal });
      const finish = (value, error) => {
        if (settled) return; settled = true; events.abort(); challengeTracking.cleanup(); signal.removeEventListener('abort', aborted);
        clearTimeout(challengeTimer);
        if (challengeId === challenge.id) challengeId = null;
        if (!value) releaseChallenge(challenge.id);
        if (value && loading) {
          dialog = null; cancelPuzzle = null;
          loading.reclaim();
          resolve(value);
          return;
        }
        for (const animation of dlg.getAnimations?.({ subtree: true }) ?? []) animation.cancel();
        // 保持 dialog 在顶层，等卡片与遮罩退场后再真正关闭。
        const remove = () => {
          if (dlg.open) dlg.close(); dlg.remove();
          if (dialog === dlg) { dialog = null; cancelPuzzle = null; }
          error ? reject(error) : resolve(value);
        };
        if (!dlg.open) { remove(); return; }
        dlg.inert = true; dlg.classList.add('is-closing');
        const exiting = dlg.getAnimations?.() ?? [];
        if (exiting.length) void Promise.allSettled(exiting.map(animation => animation.finished)).then(remove);
        else if (motion()) setTimeout(remove, 160);
        else remove();
      };
      const aborted = () => finish(null, abortError());
      const expireChallenge = () => finish(null, new CaptchaClientError('图片挑战已过期，请重新验证', 'CHALLENGE_EXPIRED'));
      let challengeTimer = setTimeout(expireChallenge, Math.max(1, challenge.expiresInMs));
      cancelPuzzle = error => finish(null, error);
      signal.addEventListener('abort', aborted, { once: true });
      function lockControls() {
        submitting = true;
        // 焦点留在弹窗内，加载期间仍可用 Escape 取消。
        if (root.activeElement === range || root.activeElement === refresh) dlg.querySelector('h3').focus({ preventScroll: true });
        if (refresh) refresh.disabled = true;
        range.disabled = true; errEl.textContent = '';
        dlg.classList.remove('has-error'); dlg.setAttribute('aria-busy', 'true'); stage.setAttribute('aria-disabled', 'true');
      }
      async function nextRound() {
        eyebrow.textContent = '正在更换图片…'; dlg.setAttribute('aria-busy', 'true');
        // 先释放旧题占用的名额，再出新题；重新计算 PoW，沿用服务端的限流与风控。
        const [, pow] = await Promise.all([request('/cancel', { id: challenge.id }, events.signal), prepareProof(events.signal)]);
        prepared = null;
        await replaceChallenge(await request('/verify', { pow }, events.signal));
      }
      async function replaceChallenge({ challenge: next, roundTripMs }) {
        if (!validChallenge(next, sliding)) throw invalidChallenge();
        if (settled) { releaseChallenge(next.id); return; }
        clearTimeout(challengeTimer);
        challenge = next; challengeId = next.id;
        agentSignal.update(next.agent);
        challengeTimer = setTimeout(expireChallenge, Math.max(1, next.expiresInMs - roundTripMs));
        // 解码下一题时同时展示本题结果，避免新图片滑入时出现空白。
        const decoding = (sliding ? [next.image, next.piece] : [next.image]).map(src => {
          const preload = new Image(); preload.src = src;
          return preload.decode();
        });
        if (sliding && next.round > 1) {
          stage.dataset.phase = 'success'; eyebrow.textContent = '拼图正确';
          decoding.push(delay(motion() ? 380 : 200, events.signal));
        }
        await Promise.all(decoding);
        if (settled) return;
        const outgoing = stage.cloneNode(true);
        outgoing.className = 'stage-outgoing'; outgoing.removeAttribute('tabindex'); outgoing.removeAttribute('role'); outgoing.setAttribute('aria-hidden', 'true'); outgoing.inert = true;
        viewport.append(outgoing);
        view.setImage(next); stage.dataset.phase = 'switching';
        const animations = [];
        try {
          if (motion() && stage.animate) {
            const distance = viewport.clientWidth, timing = { duration: 260, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'both' };
            animations.push(outgoing.animate([{ transform: 'translateX(0)' }, { transform: `translateX(-${distance}px)` }], timing));
            animations.push(stage.animate([{ transform: `translateX(${distance}px)` }, { transform: 'translateX(0)' }], timing));
            await Promise.allSettled(animations.map(animation => animation.finished));
          }
        } finally {
          for (const animation of animations) animation.cancel();
          outgoing.remove();
        }
        if (settled) return;
        challengeTracking.reset();
        submitting = false; keyboardAdjusting = false; rangeCancelled = false; rangeDrag = null;
        range.disabled = false; stage.removeAttribute('aria-disabled'); delete stage.dataset.phase;
        if (refresh) refresh.disabled = false;
        dlg.removeAttribute('aria-busy'); showProgress();
        range.focus({ preventScroll: true });
      }
      async function submit() {
        if (submitting || settled || signal.aborted) return;
        lockControls();
        const checkingSince = performance.now(), feedbackMs = motion() ? 560 : 300, exitMs = motion() ? 160 : 0;
        stage.dataset.phase = 'loading'; eyebrow.textContent = '正在验证…';
        let result = null, failure = null;
        const behavior = challengeTracking.snapshot();
        const answer = sliding ? { position: view.value } : { angle: Math.round(view.value) % 360 };
        const payload = { id: challenge.id, ...answer, ...behavior, hints: { ...tracking.getHints(), pointer: behavior.pointer } };
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const response = await request('/challenge', payload, events.signal);
              if (response.challenge) {
                await replaceChallenge(response);
                return;
              }
              result = prepareToken(response);
              break;
            }
            catch (error) {
              // 松手比最低求解间隔早时等待剩余时间；不要求用户再次拖动。
              if (attempt === 0 && error.code === 'TOO_FAST' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) { await delay(error.retryAfterMs + 25, events.signal); continue; }
              throw error;
            }
          }
        } catch (error) {
          failure = error;
        }
        if (settled) return;
        clearTimeout(challengeTimer);
        // 请求与最短加载反馈并行；使用同一个可取消信号管理所有等待。
        try {
          await delay(Math.max(0, 500 - (performance.now() - checkingSince)), events.signal);
          if (result && result.tokenExpiresAt <= performance.now() + feedbackMs + exitMs) {
            result = null; failure = new CaptchaClientError('令牌已过期，请重新验证', 'TOKEN_EXPIRED');
          }
          if (loading && result && !failure) { finish(result); return; }
          stage.dataset.phase = failure ? 'failure' : 'success';
          dlg.removeAttribute('aria-busy'); eyebrow.textContent = failure ? '验证失败' : '验证通过';
          if (failure) {
            errEl.textContent = sliding && failure.code === 'CHALLENGE_EXHAUSTED' ? '未通过，请再试一次' : failure.message;
            dlg.classList.add('has-error');
            void shakeDialog(dlg);
          }
          const drawing = dlg.querySelector(failure ? '.stage-cross' : '.stage-check').getAnimations?.() ?? [];
          await Promise.allSettled(drawing.map(animation => animation.finished));
          if (settled) return;
          await delay(drawing.length ? 180 : motion() ? feedbackMs : 300, events.signal);
          if (settled) return;
          if (failure && ['POSITION_INCORRECT', 'ANGLE_INCORRECT', 'BEHAVIOR_REJECTED', 'CHALLENGE_EXHAUSTED', 'CHALLENGE_EXPIRED'].includes(failure.code)) await nextRound();
          else finish(result, failure);
        } catch (error) {
          if (!settled) finish(null, error);
        }
      }
      if (refresh) listen(refresh, 'click', () => {
        if (submitting || settled || drag || rangeDrag) return;
        lockControls();
        void nextRound().catch(error => finish(null, error));
      });
      listen(range, 'input', () => {
        if (submitting || settled) return;
        if (rangeDrag && Number(range.value) !== rangeDrag.start) rangeDrag.changed = true;
        view.paint(Number(range.value));
      });
      listen(range, 'pointerdown', e => {
        if (e.button !== 0 || submitting || settled || rangeDrag || drag) { e.preventDefault(); return; }
        keyboardAdjusting = false; rangeCancelled = false;
        rangeDrag = { pointer: e.pointerId, start: Number(range.value), changed: false };
        range.setPointerCapture(e.pointerId);
      });
      listen(range, 'pointerup', e => {
        if (!rangeDrag || e.pointerId !== rangeDrag.pointer) return;
        const changed = rangeDrag.changed; rangeDrag = null;
        if (changed) void submit();
      });
      for (const event of ['pointercancel', 'lostpointercapture']) listen(range, event, e => {
        if (!rangeDrag || e.pointerId !== rangeDrag.pointer) return;
        rangeDrag = null; rangeCancelled = true;
      });
      // change 表示控件提交了值，不保证指针已经松开；拖动只由对应的 pointerup 提交。
      listen(range, 'change', () => { if (!rangeDrag && !keyboardAdjusting && !rangeCancelled) void submit(); });
      function keydown(e, control) {
        if (!isSliderKey(e.key) || submitting || settled) return;
        if (drag || rangeDrag) { e.preventDefault(); return; }
        e.preventDefault(); keyboardAdjusting = true;
        challengeTracking.recordKey(e.key, control, view.value);
        if (e.key === 'Enter') void submit();
        else view.paint(keyboardValue(Math.round(view.value), e.key, control, sliding));
      }
      listen(range, 'keydown', e => keydown(e, 'range'));
      listen(stage, 'keydown', e => keydown(e, 'stage'));
      listen(stage, 'pointerdown', e => {
        if (e.button !== 0 || submitting || drag || rangeDrag) return;
        drag = { offset: view.pointerValue(e) - view.value, pointer: e.pointerId, moved: false };
        stage.setPointerCapture(e.pointerId); stage.classList.add('dragging'); e.preventDefault();
      });
      listen(stage, 'pointermove', e => {
        if (!drag || e.pointerId !== drag.pointer) return;
        const previous = view.value;
        view.paint(view.pointerValue(e) - drag.offset);
        if (view.value !== previous) drag.moved = true;
      });
      for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(stage, event, e => {
        if (!drag || e.pointerId !== drag.pointer) return;
        const moved = drag.moved; drag = null; stage.classList.remove('dragging');
        if (event === 'pointerup' && moved) void submit();
      });
      listen(dlg.querySelector('[data-cancel]'), 'click', () => finish(null));
      listen(dlg, 'keydown', e => { if (e.key === 'Escape') { e.preventDefault(); finish(null); } });
      listen(dlg, 'cancel', e => { e.preventDefault(); finish(null); });
      listen(dlg, 'close', () => finish(null));
      listen(dlg, 'click', e => { if (e.target === dlg) { const r = dlg.getBoundingClientRect(); if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) finish(null); } });
      try {
        if (!dlg.open) dlg.showModal();
        if (from) expandChallenge(dlg, from);
        dlg.querySelector('h3').focus({ preventScroll: true });
      } catch (err) { finish(null, err); }
    });
  }
  function reset() {
    if (destroyed) return;
    controller.abort(); cancelPuzzle?.(); controller = new AbortController();
    clearTimeout(expiryTimer); expiryTimer = null; token = null; expiresAt = 0; prepared = null; proofTask = null; reportTask = null; task = null;
    activeIntent = undefined;
    clicks.reset();
    agentSignal.clear();
    if (agentSignal()) state('error', '已标记为机器人', '已检测到自动化代理，验证被拒绝');
    else state('idle', '我不是机器人');
  }
  function getToken() { if (agentSignal()) return null; if (token && performance.now() >= expiresAt) { reset(); notify('onExpire'); } return token; }
  function verify(activation) {
    if (destroyed) return Promise.reject(new CaptchaClientError('组件已销毁', 'DESTROYED'));
    if (getToken()) return Promise.resolve(token);
    if (task) return task;
    const signal = controller.signal;
    const job = (async () => {
      let loading, cancelled = false, click = false, result;
      state('loading', '正在验证');
      try {
        if (signal.aborted) throw abortError();
        if (trigger) loading = showLoading(root, signal, () => { cancelled = true; reset(); }, motion());
        for (let attempt = 0; ; attempt++) {
          try {
            const pow = await prepareProof(signal);
            if (signal.aborted) throw abortError();
            const { readyAt } = prepared;
            click = prepared.click;
            if (click && !activation && !agentSignal()) throw new CaptchaClientError('请点击验证按钮，或聚焦后按回车或空格', 'CLICK_REQUIRED');
            prepared = null;
            if (readyAt > performance.now()) await delay(readyAt - performance.now() + 5, signal);
            const behavior = click ? activation : { trajectory: tracking.getTrajectory(), formBehavior: tracking.getFormBehavior(), hints: tracking.getHints() };
            result = await request('/verify', { pow, ...behavior }, signal);
            break;
          } catch (error) {
            if (!signal.aborted && error.code === 'POW_RETRY' && attempt < 2) {
              prepared = null;
              continue;
            }
            throw error;
          }
        }
        if (signal.aborted) throw abortError();
        if (click && result.challenge) throw new CaptchaClientError('单击验证响应无效');
        if (result.challenge) {
          const { challenge } = result;
          if (loading) {
            const sliding = challenge.mode === 'puzzle';
            if (!validChallenge(challenge, sliding)) throw new CaptchaClientError('服务端返回了不正确的图片挑战');
            // 加载卡片尚未交给挑战弹窗时，取消或解码失败也要释放题目。
            const release = () => releaseChallenge(challenge.id);
            signal.addEventListener('abort', release, { once: true });
            try {
              const started = performance.now();
              await loading.ready(sliding ? [challenge.image, challenge.piece] : [challenge.image]);
              challenge.expiresInMs -= performance.now() - started;
              if (challenge.expiresInMs <= 0) throw new CaptchaClientError('图片挑战已过期，请重新验证', 'CHALLENGE_EXPIRED');
            } catch (error) {
              if (!signal.aborted) release();
              throw error;
            } finally { signal.removeEventListener('abort', release); }
          }
          result = await puzzle(challenge, signal, loading);
        } else {
          result = prepareToken(result);
          if (loading) {
            if (!click) await loading.ready();
            loading.reclaim();
          }
        }
        if (signal.aborted) throw abortError();
        if (!result) { state('idle', '我不是机器人'); return null; }
        const until = result.tokenExpiresAt;
        // 单击成功反馈可覆盖最后一段等待，业务回调仍严格遵守令牌可用时间。
        const overlap = click && loading ? (motion() ? 300 : 200) : 0;
        const wait = result.tokenUsableAt - performance.now() - overlap;
        if (wait > 0) await delay(wait, signal);
        if (loading && !agentSignal() && until > performance.now() + (motion() ? 1100 : 320)) {
          await loading.showResult(true, checkmark, click);
        }
        while (performance.now() < result.tokenUsableAt) await delay(result.tokenUsableAt - performance.now(), signal);
        if (signal.aborted) throw abortError();
        if (agentSignal()) throw new CaptchaClientError('已检测到自动化代理，验证被拒绝', 'BOT_DETECTED');
        if (until <= performance.now()) throw new CaptchaClientError('令牌已过期，请重新验证', 'TOKEN_EXPIRED');
        token = result.token; expiresAt = until;
        loading?.close();
        expiryTimer = setTimeout(() => { reset(); notify('onExpire'); }, Math.max(1, until - performance.now()));
        state('verified', '验证通过'); notify('onSuccess', result.token); return result.token;
      } catch (error) {
        if (loading && !signal.aborted && ['BEHAVIOR_REJECTED', 'BOT_DETECTED'].includes(error.code)) {
          if (click) {
            loading.reclaim();
            await loading.showResult(false, cross);
          } else await loading.shake();
        }
        if (cancelled) return null;
        if (!signal.aborted && ['INTENT_INVALID', 'INTENT_REQUIRED'].includes(error.code)) { activeIntent = undefined; prepared = null; }
        if (!signal.aborted) { state('error', '验证失败，点击重试', error.message); notify('onError', error); }
        throw error;
      } finally { loading?.close(); }
    })();
    task = job;
    void job.finally(() => { if (task === job) task = null; }).catch(() => {});
    return job;
  }
  button.addEventListener('click', e => {
    if (trigger) {
      if (e.defaultPrevented) return;
      e.preventDefault();
      if (trigger.type === 'submit' && trigger.form && !trigger.formNoValidate && !trigger.form.noValidate && !trigger.form.reportValidity()) return;
    }
    const activation = clicks.take(e);
    if (activation) {
      activation.hints = { ...tracking.getHints(), pointer: activation.click.pointer };
      activation.formBehavior = tracking.getFormBehavior();
    }
    if (!trigger && motion() && !button.classList.contains('verified')) { const ripple = document.createElement('span'); ripple.className = 'ripple'; const r = button.getBoundingClientRect(); ripple.style.left = `${e.clientX ? e.clientX - r.left : r.width / 2}px`; ripple.style.top = `${e.clientY ? e.clientY - r.top : r.height / 2}px`; button.append(ripple); ripple.addEventListener('animationend', () => ripple.remove(), { once: true }); }
    void verify(activation).catch(() => {});
  }, { signal: lifetime.signal });
  if (options.prewarm !== false) {
    const warm = () => {
      if (clickMode && !destroyed && !task && !token && !agentSignal()) void prepareProof().catch(() => {});
    };
    void prepareProof().catch(() => {});
    // 长时间填表或重置后，用户再次靠近按钮时按需补充凭证。
    button.addEventListener('pointerenter', warm, { signal: lifetime.signal });
    button.addEventListener('focus', warm, { signal: lifetime.signal });
  }
  return { verify: () => verify(), getToken, reset, destroy() { if (destroyed) return; reset(); destroyed = true; lifetime.abort(); tracking.cleanup(); dialog?.remove(); host.remove(); notify('onStateChange', 'destroyed'); } };
}
export const Captcha = { render };
export default Captcha;
