// 每条样本只描述一次交互，服务端的凭据、状态与请求频率由集成测试独立覆盖。
export const clickHeaders = {
  'user-agent': 'Mozilla/5.0', 'accept-language': 'zh-CN', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
};
const hints = { dpr: 2, sw: 1200, sh: 800, vw: 1024, vh: 700, tz: 0, timeZone: 'UTC', lang: ['zh-CN'] };
const target = { x: 200, y: 180, width: 150, height: 48 };
const tap = [{ x: 270, y: 201, t: 0 }, { x: 270, y: 201, t: 82 }];
const natural = [
  { x: 33, y: 90, t: 0 }, { x: 50, y: 99, t: 16 }, { x: 101, y: 119, t: 32 },
  { x: 193, y: 172, t: 48 }, { x: 244, y: 191, t: 64 }, { x: 268, y: 200, t: 80 },
  { x: 270, y: 201, t: 158 }, { x: 270, y: 201, t: 242 },
];
const mechanical = Array.from({ length: 11 }, (_, i) => ({ x: 70 + 20 * i, y: 201, t: 24 * i }));
const periodic = Array.from({ length: 13 }, (_, i) => ({ x: 90 + 30 * Math.floor(i / 2) + (i % 2) * 10, y: 201, t: 25 * Math.floor(i / 2) + (i % 2) * 10 }));
export function clickSample(pointer = 'mouse') {
  const click = { pointer, trusted: true, visible: true, webdriver: false, elapsedMs: 1250 };
  if (pointer === 'keyboard') Object.assign(click, { key: 'Enter', holdMs: 0 });
  else click.target = target;
  return { click, hints: { ...hints, pointer }, trajectory: pointer === 'keyboard' ? null : pointer === 'mouse' ? natural : tap };
}

const mouse = clickSample(), keyboard = clickSample('keyboard');
const good = (name, input, headers = clickHeaders) => ({ name, input, headers, expectedPass: true });
const bad = (name, changes, reason, headers = clickHeaders) => ({ name, input: { ...mouse, ...changes }, headers, expectedPass: false, reason });
export const clickScenarios = [
  good('固定刷新率且自然减速', mouse),
  good('鼠标已经停在按钮上', { ...mouse, trajectory: tap }),
  good('触屏原地点按', clickSample('touch')),
  good('笔尖轻微移动', { ...clickSample('pen'), trajectory: [tap[0], { ...tap[1], x: 274 }] }),
  good('回车键按下即激活', keyboard),
  good('空格键松开激活', { ...keyboard, click: { ...keyboard.click, key: ' ', holdMs: 120 } }),
  good('浏览器语言与请求语言不同', mouse, { ...clickHeaders, 'accept-language': 'en' }),
  good('触屏设备接入鼠标', { ...mouse, hints: { ...mouse.hints, coarse: true } }),
  bad('未点击', { click: null }, 'CLICK_INVALID'),
  bad('脚本派发事件', { click: { ...mouse.click, trusted: false } }, 'CLICK_UNTRUSTED'),
  bad('页面不可见', { click: { ...mouse.click, visible: false } }, 'CLICK_UNTRUSTED'),
  bad('自动化驱动', { click: { ...mouse.click, webdriver: true } }, 'CLICK_UNTRUSTED'),
  bad('删除自动化标志', { click: { ...mouse.click, webdriver: undefined } }, 'CLICK_UNTRUSTED'),
  bad('缺失按下和松开', { trajectory: null }, 'CLICK_SEQUENCE_INVALID'),
  bad('时间倒序', { trajectory: [...tap].reverse() }, 'CLICK_INVALID'),
  bad('操作跨越未来', { click: { ...mouse.click, elapsedMs: 180 } }, 'CLICK_SEQUENCE_INVALID'),
  bad('瞬间松开', { trajectory: [tap[0], { ...tap[1], t: 1 }] }, 'CLICK_DURATION'),
  bad('未命中按钮', { click: { ...mouse.click, target: { ...target, y: 30 } } }, 'CLICK_OUTSIDE'),
  bad('按住拖动', { trajectory: [tap[0], { ...tap[1], x: 310 }] }, 'CLICK_DRAG'),
  bad('重复的匀速轨迹', { trajectory: [...mechanical, { ...tap[1], t: 333 }] }, 'CLICK_MECHANICAL'),
  bad('随机间隔下的等步长平移', { trajectory: [...mechanical.map((p, i) => ({ ...p, t: p.t + i % 3 * 5 })), { ...tap[1], t: 333 }] }, 'CLICK_MECHANICAL'),
  bad('周期性轨迹', { trajectory: [...periodic, { ...tap[1], t: 250 }] }, 'CLICK_MECHANICAL'),
  bad('输入方式矛盾', { hints: keyboard.hints }, 'CLICK_INVALID'),
  bad('以键盘掩盖机械轨迹', { ...keyboard, trajectory: mechanical }, 'CLICK_KEY_INVALID'),
  bad('无关键盘按键', { ...keyboard, click: { ...keyboard.click, key: 'a' } }, 'CLICK_KEY_INVALID'),
  bad('缺少浏览器提示', { hints: null }, 'CLICK_INVALID'),
  bad('没有实际请求头', {}, 'CLICK_CONTEXT', {}),
  bad('自动化请求头', {}, 'CLICK_CONTEXT', { ...clickHeaders, 'user-agent': 'curl/8' }),
  bad('文档导航冒充组件请求', {}, 'CLICK_CONTEXT', { ...clickHeaders, 'sec-fetch-mode': 'navigate' }),
];
