import { boardHeight, boardWidth, pieceSize, maxPosition } from '../puzzle-layout.js';
import logo from './logo.svg';

const isPng = value => typeof value === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value);
export function validChallenge(value, sliding) {
  if (!value || !/^[a-f0-9]{32}$/.test(value.id) || !isPng(value.image) ||
      !Number.isFinite(value.expiresInMs) || value.expiresInMs <= 0) return false;
  return sliding ? value.mode === 'puzzle' && isPng(value.piece) && Number.isInteger(value.pieceY) &&
    value.pieceY >= 0 && value.pieceY <= boardHeight - pieceSize : value.mode === undefined;
}

export function createChallengeView(dlg, sliding) {
  const titleId = `captcha-title-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  const helpId = `${titleId}-help`;
  const max = sliding ? maxPosition : 359;
  const title = sliding ? '拖动滑块，完成<strong>拼图</strong>' : '拖动滑块, 使图片方向为<strong>正</strong>';
  const brand = '<img class="puzzle-logo" width="99" height="20" alt="NCaptcha" draggable="false">';
  dlg.className = sliding ? 'puzzle sliding' : 'puzzle';
  dlg.setAttribute('aria-labelledby', titleId);
  dlg.innerHTML = `<p class="puzzle-eyebrow" role="status"></p>
    <h3 id="${titleId}" tabindex="-1">${title}</h3>
    <div class="stage-viewport">
      <div class="stage" tabindex="0" role="slider" aria-label="${sliding ? '移动拼图块' : '旋转图片'}"
        aria-describedby="${helpId}" aria-valuemin="0" aria-valuemax="${max}">
        <img class="board" alt="${sliding ? '拼图背景' : '旋转验证图片'}" draggable="false">
        ${sliding ? '<img class="piece" alt="拼图块" draggable="false">' : ''}
        <span class="stage-spinner" aria-hidden="true"></span>
        <span class="stage-result" aria-hidden="true"><svg viewBox="0 0 64 64">
          <path class="stage-check" pathLength="1" d="M16 33 28 45 49 21"/>
          <path class="stage-cross" pathLength="1" d="m22 22 20 20 m0-20-20 20"/>
        </svg></span>
      </div>
    </div>
    <div class="error-text" role="alert"></div>
    <input class="range" type="range" min="0" max="${max}" step="1" value="0"
      aria-label="${sliding ? '拼图位置' : '旋转图片角度'}" aria-describedby="${helpId}">
    ${sliding ? `<div class="slide-footer">${brand}
        <button type="button" class="refresh" aria-label="换一张"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 14.7 2M19 16a8 8 0 0 1-14.7-2"/></svg><span>换一张</span></button>
      </div>` : brand}
    <p id="${helpId}" class="sr-only">拖动滑块，松开后验证。也可用方向键微调，按 Enter 确认，按 Escape 或点击弹窗外取消。</p>
    <button type="button" class="${sliding ? 'slide-close' : 'puzzle-cancel'}" data-cancel aria-label="取消验证">
      ${sliding ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>' : '取消'}
    </button>`;
  dlg.querySelector('.puzzle-logo').src = logo;
  const board = dlg.querySelector('.board'), piece = dlg.querySelector('.piece');
  const stage = dlg.querySelector('.stage'), range = dlg.querySelector('.range');
  const errEl = dlg.querySelector('.error-text');
  let value = 0;

  function paint(next) {
    if (sliding) {
      value = Math.max(0, Math.min(maxPosition, Math.round(next)));
      piece.style.transform = `translateX(${100 * value / pieceSize}%)`;
    } else {
      value = ((next % 360) + 360) % 360;
      board.style.transform = `rotate(${value}deg)`;
    }
    const rounded = sliding ? value : Math.round(value) % 360;
    const description = sliding ? `${Math.round(value / maxPosition * 100)}%` : `${rounded} 度`;
    range.value = String(rounded);
    range.setAttribute('aria-valuetext', description);
    stage.setAttribute('aria-valuenow', String(rounded));
    stage.setAttribute('aria-valuetext', description);
    errEl.textContent = ''; dlg.classList.remove('has-error');
  }
  function setImage(challenge) {
    board.src = challenge.image;
    if (sliding) {
      piece.src = challenge.piece;
      piece.style.width = `${100 * pieceSize / boardWidth}%`;
      piece.style.top = `${100 * challenge.pieceY / boardHeight}%`;
    }
    paint(0);
  }
  function pointerValue(event) {
    const r = stage.getBoundingClientRect();
    if (sliding) return (event.clientX - r.left) * boardWidth / r.width;
    return Math.atan2(event.clientY - r.top - r.height / 2, event.clientX - r.left - r.width / 2) * 180 / Math.PI;
  }
  return { stage, range, errEl, paint, setImage, pointerValue, get value() { return value; },
    viewport: dlg.querySelector('.stage-viewport'), eyebrow: dlg.querySelector('.puzzle-eyebrow'), refresh: dlg.querySelector('.refresh') };
}
