import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
await import('./build-workers.js');
const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath;
if (!npm) throw new Error('请通过 npm run test:package 运行');
function run(cmd, args, cwd = root) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr + result.stdout);
  return result.stdout;
}
const packed = JSON.parse(run(process.execPath, [npm, 'pack', '--json', '--ignore-scripts']));
const info = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
assert.ok(!info.files.some(file => /^(?:test|landing|examples)\//.test(file.path) || file.path === 'src/landing.js'));
assert.deepEqual(info.files.filter(file => file.path.startsWith('dist/')).map(file => file.path).sort(), ['dist/captcha.css', 'dist/captcha.esm.js', 'dist/captcha.js', 'dist/pow-worker.js']);
for (const name of ['src/index.js', 'src/index.d.ts', 'src/http.js', 'src/client/index.d.ts', 'dist/captcha.js', 'dist/captcha.esm.js', 'dist/captcha.css', 'dist/pow-worker.js', 'assets/puzzles/puzzle-1.png', 'workers/index.js', '.workers/puzzles.js', 'docs/WORKERS.md']) assert.ok(info.files.some(file => file.path === name), name);
assert.ok(!info.files.some(file => file.path === '.dev.vars' || file.path === '.env' || file.path === 'wrangler.jsonc' || file.path === 'docs/DEPLOYED.md' || file.path.startsWith('.deployment/') || file.path.startsWith('.wrangler/') || file.path.startsWith('.workers/bundle/')));
await fs.mkdir(path.join(root, '.package-check'), { recursive: true });
const directory = await fs.mkdtemp(path.join(root, '.package-check/run-'));
await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: 'captcha-integration-check', private: true, type: 'module' }));
run(process.execPath, [npm, 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', path.join(root, info.filename)], directory);
await fs.writeFile(path.join(directory, 'verify.mjs'), `
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createCaptcha, createMemoryStore, assessChallengeBehavior } from '@haitang000/ncaptcha';
import { createHttpHandler } from '@haitang000/ncaptcha/http';
const memory = createMemoryStore();
let answer;
const store = { ...memory, async set(key, value, ttl) { if (key.includes(':challenge:')) answer = value.answer; return memory.set(key, value, ttl); } };
const c = createCaptcha({ store, powBits:0, minSolveMs:0, minTokenAgeMs:0 });
const submit = (ctx, challenge) => c.solveChallenge({...ctx,id:challenge.id,angle:-answer,trajectory:[{x:0,y:0,t:0},{x:20,y:0,t:40},{x:25,y:0,t:100}]});
assert.equal(assessChallengeBehavior({angle:0,trajectory:[{x:0,y:0,t:0},{x:1,y:0,t:45},{x:2,y:0,t:130}]},{elapsedMs:1000}).passed,true);
const handler = createHttpHandler(c);
const server = http.createServer(async (req,res)=>{ if (!await handler(req,res)) { res.writeHead(404);res.end(); } });
server.listen(0,'127.0.0.1'); await once(server,'listening');
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const name of ['captcha.js','captcha.esm.js','captcha.css','pow-worker.js']) assert.equal((await fetch(base+'/captcha/assets/'+name)).status,200);
  const ctx = {ip:'127.0.0.1',action:'integration'};
  const p = await c.createPow(ctx);
  const {challenge} = await c.verifyBehavior({...ctx,pow:{prefix:p.prefix,nonce:'0'}});
  assert.ok(challenge.image.startsWith('data:image/png;base64,'));
  await c.cancelChallenge({...ctx,id:challenge.id});
  c.setMode('normal');
  const next = await c.createPow(ctx);
  const checked = await c.verifyBehavior({...ctx,pow:{prefix:next.prefix,nonce:'0'},formBehavior:{totalMs:5000,focusOrder:['a','b'],fields:{a:{n:6,meanGap:100,varGap:300},b:{n:6,meanGap:100,varGap:300}}}});
  assert.ok(checked.challenge); assert.equal(checked.token, undefined);
  const continued = await submit(ctx, checked.challenge);
  assert.equal(continued.token, undefined); assert.equal(continued.challenge.round, 2);
  const result = await submit(ctx, continued.challenge);
  assert.equal(await c.consumeToken({...ctx,token:result.token}),true);
  assert.equal(await c.consumeToken({...ctx,token:result.token}),false);
  const binding = {...ctx,sessionId:'package-server-session',intentId:'package-server-operation'};
  const {intent} = await c.createIntent(binding);
  const boundContext = {...ctx,intent};
  const boundPow = await c.createPow(boundContext);
  const boundChallenge = (await c.verifyBehavior({...boundContext,pow:{prefix:boundPow.prefix,nonce:'0'}})).challenge;
  const boundNext = await submit(boundContext, boundChallenge);
  const boundResult = await submit(boundContext, boundNext.challenge);
  assert.equal(await c.consumeToken({...binding,sessionId:'another-session',token:boundResult.token}),false);
  assert.equal(await c.consumeToken({...binding,token:boundResult.token}),true);
  assert.equal(await c.consumeToken({...binding,token:boundResult.token}),false);
  c.setMode('click');
  const browser = {...ctx,hints:{dpr:1,sw:1024,sh:768,vw:900,vh:600,lang:['zh'],tz:0,pointer:'touch'},
    requestHeaders:{'user-agent':'Mozilla/5.0','accept-language':'zh'}};
  const clickPow = await c.createPow(browser);
  assert.equal(clickPow.mode,'click');
  const clicked = await c.verifyBehavior({...browser,pow:{prefix:clickPow.prefix,nonce:'0'},
    click:{pointer:'touch',trusted:true,visible:true,webdriver:false,elapsedMs:900,target:{x:0,y:0,width:160,height:48}},
    trajectory:[{x:22,y:21,t:0},{x:22,y:21,t:85}]});
  assert.equal(await c.consumeToken({...ctx,token:clicked.token}),true);
  assert.equal(await c.consumeToken({...ctx,token:clicked.token}),false);
  console.log('安装后的包已通过单击、图片、HTTP 静态资源及一次性业务消费测试。');
} finally { server.closeAllConnections(); await new Promise(r=>server.close(r)); await c.close(); await memory.close(); }
`);
console.log(run(process.execPath, ['verify.mjs'], directory).trim());
console.log(`分发包：${path.join(root, info.filename)}（${info.files.length} 个文件）`);
