import { delay } from './pow.js';

export function shakeDialog(dlg) {
  if (!dlg.open || !dlg.animate || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const frames = [0, -8, 7, -5, 3, -1, 0].map(x => ({ transform: `translateX(${x}px)` }));
  const animation = dlg.animate(frames, { id: 'captcha-shake', duration: 340, easing: 'ease-out' });
  return animation.finished.catch(() => {}); // 用户可随时关闭弹窗。
}

// 外部按钮触发时先显示小卡片，出图后交给原有的挑战逻辑，整个过程保留同一个遮罩。
export function showLoading(root, signal, cancel, motion) {
  const dlg = document.createElement('dialog');
  dlg.className = 'puzzle preparing';
  dlg.setAttribute('aria-label', '正在验证');
  dlg.setAttribute('aria-busy', 'true');
  dlg.innerHTML = `<span class="dots" aria-hidden="true">${'<i></i>'.repeat(9)}</span>`;
  let events = new AbortController();
  const listen = (el, type, fn) => el.addEventListener(type, fn, { signal: events.signal });
  const detach = () => events.abort();
  function close() {
    if (events.signal.aborted) return;
    detach();
    if (dlg.open) dlg.close();
    dlg.remove();
  }
  listen(signal, 'abort', close);
  listen(dlg, 'cancel', e => { e.preventDefault(); cancel(); });
  listen(dlg, 'close', cancel);
  listen(dlg, 'click', e => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) cancel();
  });
  root.append(dlg);
  try { dlg.showModal(); } catch (error) { close(); throw error; }
  const until = performance.now() + (motion ? 420 : 180);
  return {
    close,
    // 结果反馈期间保留同一个弹窗，避免点到遮罩取消已完成的验证。
    reclaim() {
      detach();
      events = new AbortController();
      listen(signal, 'abort', close);
      listen(dlg, 'cancel', e => e.preventDefault());
    },
    async showResult(passed, icon, quick = false) {
      const shrink = !dlg.classList.contains('preparing');
      const animate = motion && dlg.animate;
      const from = dlg.getBoundingClientRect();
      if (animate && !quick) {
        await Promise.all([...dlg.children].map(child =>
          child.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 90, fill: 'forwards' }).finished));
        signal.throwIfAborted();
      }
      dlg.replaceChildren();
      dlg.className = 'puzzle preparing';
      dlg.removeAttribute('aria-labelledby');
      if (shrink && animate) {
        await dlg.animate([
          { width: from.width + 'px', height: from.height + 'px' },
          { width: dlg.offsetWidth + 'px', height: dlg.offsetHeight + 'px' }
        ], { duration: 280, easing: 'cubic-bezier(.4,0,.2,1)' }).finished;
        signal.throwIfAborted();
      }
      dlg.removeAttribute('aria-busy');
      dlg.setAttribute('aria-label', passed ? '验证通过' : '验证失败');
      dlg.classList.add(passed ? 'passed' : 'failed');
      dlg.innerHTML = icon;
      if (!passed) void shakeDialog(dlg);
      await delay(quick ? (animate ? 320 : 200) : (animate ? 540 : 320), signal);
      dlg.classList.add('is-closing');
      await Promise.allSettled((dlg.getAnimations?.() ?? []).map(a => a.finished));
      signal.throwIfAborted();
    },
    shake: () => !events.signal.aborted && shakeDialog(dlg),
    async ready(images = []) {
      const pending = images.map(src => {
        const img = new Image(); img.src = src;
        return img.decode();
      });
      const fadeMs = motion && images.length && dlg.animate ? 90 : 0;
      await Promise.all([delay(Math.max(0, until - fadeMs - performance.now()), signal), ...pending]);
      signal.throwIfAborted();
      if (fadeMs) {
        const dots = dlg.querySelector('.dots');
        await dots.animate([{ opacity: 1 }, { opacity: 0 }], { duration: fadeMs, fill: 'forwards' }).finished;
      }
      signal.throwIfAborted();
    },
    take() {
      detach();
      dlg.removeAttribute('aria-label');
      dlg.removeAttribute('aria-busy');
      return dlg;
    },
  };
}

export function expandChallenge(dlg, from) {
  if (!dlg.animate) return;
  const timing = { duration: 290, easing: 'cubic-bezier(.23,1,.32,1)' };
  const x = from.width / dlg.offsetWidth, y = from.height / dlg.offsetHeight;
  dlg.animate([{ transform: `scale(${x},${y})` }, { transform: 'scale(1)' }], timing);
  for (const child of dlg.children) {
    child.animate([{ opacity: 0 }, { opacity: 1 }], { ...timing, duration: 220, delay: 45, fill: 'backwards' });
  }
}
