// 独立本地预览只提供组件、验证和令牌消费，不提供测试服务器的答案接口。
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createCaptcha } from '../src/index.js';
import { createHttpHandler, getClientIp, readJson, sendJson } from '../src/http.js';

// 每次启动使用独立的资源路径，避免重新构建后浏览器沿用旧的脚本或样式。
const assetPath = `/preview/assets/${Date.now()}`;
const logo = readFileSync(new URL('../src/client/logo.svg', import.meta.url), 'base64');
const page = readFileSync(new URL('./fixtures/preview.html', import.meta.url), 'utf8')
  .replace('{{assets}}', assetPath).replace('{{logo}}', logo);

export function createPreview(origin, store) {
  // 独立实例避免多个预览标签页互相切换模式。每个实例只核验自身签发的令牌。
  const modes = ['puzzle', 'strict', 'click'].map(mode => {
    const captcha = createCaptcha({ mode, store, reputationProvider: 'off', powBits: 6, minSolveMs: 250,
      maxChallengesPerIp: 30, challengeRateLimit: 1000, rateLimit: 10000 });
    const base = `/preview/${mode}`;
    const handle = createHttpHandler(captcha, { basePath: base + '/v1', assetPath, allowedOrigins: [origin] });
    return { captcha, base, handle };
  });
  return {
    async handle(req, res) {
      const { pathname } = new URL(req.url, origin);
      if (req.method === 'GET' && ['/preview', '/test/puzzle'].includes(pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(page);
        return true;
      }
      if (pathname.startsWith(assetPath + '/')) return modes[0].handle(req, res);
      const route = modes.find(({ base }) => pathname.startsWith(base + '/'));
      if (!route) return false;
      if (pathname === route.base + '/submit' && req.method === 'POST') {
        const { token } = await readJson(req);
        const success = await route.captcha.consumeToken({ ip: getClientIp(req), action: 'demo', token });
        sendJson(res, success ? 200 : 400, { success });
        return true;
      }
      return route.handle(req, res);
    },
    close: () => Promise.all(modes.map(({ captcha }) => captcha.close())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PREVIEW_PORT ?? process.env.PUZZLE_PORT ?? 18880);
  const origin = `http://127.0.0.1:${port}`;
  const preview = createPreview(origin);
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/') { res.writeHead(302, { Location: '/preview' }); res.end(); return; }
      if (!await preview.handle(req, res)) { res.writeHead(404); res.end(); }
    } catch (error) { sendJson(res, error.status ?? 500, { error: error.message }); }
  });
  server.on('close', preview.close);
  server.listen(port, '127.0.0.1', () => console.log(`nCaptcha 验证码预览 ${origin}/preview`));
}
