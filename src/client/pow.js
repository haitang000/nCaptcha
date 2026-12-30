import { createPowChecker } from './hash.js';
export function abortError() { return new DOMException('验证已取消', 'AbortError'); }
export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
// 跨域 URL 无法直接创建 Worker，使用构建时内联的同源 Blob；严格 CSP 拒绝时回退主线程。
export function startPowWorker(url, inlineSource = '') {
  if (typeof Worker === 'undefined') return null;
  let workerUrl = url, blobUrl = '';
  try {
    if (inlineSource) {
      blobUrl = URL.createObjectURL(new Blob([inlineSource], { type: 'text/javascript' }));
      workerUrl = blobUrl;
    }
    const worker = new Worker(workerUrl);
    const pending = { worker, blobUrl };
    worker.onerror = event => {
      event.preventDefault();
      worker.terminate();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
      pending.worker = null;
    };
    return pending;
  } catch {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    return null;
  }
}
export function stopPowWorker(pending) {
  if (!pending) return;
  pending.worker?.terminate();
  if (pending.blobUrl) URL.revokeObjectURL(pending.blobUrl);
  pending.blobUrl = '';
}
export async function solvePow({ prefix, bits, expiresInMs }, worker, signal) {
  if (!Number.isInteger(bits) || bits < 0 || bits > 28 || typeof prefix !== 'string' || prefix.length > 128 || !Number.isFinite(expiresInMs) || expiresInMs <= 0) throw new Error('服务端返回了不正确的 PoW 参数');
  if (signal.aborted) throw abortError();
  if (!bits) return '0';
  const deadline = performance.now() + expiresInMs;
  try {
    if (worker) {
      return await new Promise((resolve, reject) => {
        const stop = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); };
        const cancel = () => { stop(); reject(abortError()); };
        const timer = setTimeout(() => { stop(); reject(new Error('验证计算超时')); }, expiresInMs);
        signal.addEventListener('abort', cancel, { once: true });
        worker.onmessage = ({ data }) => { stop(); data?.nonce != null ? resolve(data.nonce) : reject(new Error(data?.error || '验证计算失败')); };
        worker.onerror = event => { event.preventDefault(); stop(); reject(new Error('Worker 不可用')); };
        worker.postMessage({ prefix, bits });
      });
    }
  } catch (err) { if (signal.aborted) throw abortError(); }
  const passes = createPowChecker(prefix, bits);
  let nonce = 0;
  while (nonce <= 0x7fffffff && performance.now() < deadline) {
    const end = Math.min(deadline, performance.now() + 8);
    do {
      // 每批检查一次时钟，保留主线程的 8ms 时间片和取消能力。
      const stop = Math.min(nonce + 128, 0x80000000);
      for (; nonce < stop; nonce++) if (passes(nonce)) return String(nonce);
    } while (nonce <= 0x7fffffff && performance.now() < end);
    await delay(0, signal);
  }
  throw new Error('验证计算超时，请重试');
}
