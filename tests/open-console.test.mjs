// open-console 失败路径回归测试。
// 运行：node tests/open-console.test.mjs 或 node --test tests/open-console.test.mjs
// index.js 在导入时会启动轮询/维护定时器，测试结束必须强制 process.exit。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

let failed = false;

const warnings = [];
const toasts = [];
const opened = [];
const storage = new Map();

globalThis.fetch = async () => { throw new Error('console offline'); };
globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => message,
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: () => '',
    write: () => {},
  },
  ui: { toast: (text) => toasts.push(String(text)) },
  spawn: () => ({ pid: 1, kill() {} }),
};

const originalWarn = console.warn;
console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };

let menuAction;
let setConsoleAlive;
try {
  ({ menuAction } = await import('../index.js'));
  ({ setConsoleAlive } = await import('../shared/console-state.js'));
  // 等 console-launcher 的启动探测落定，避免它在测试中途改 consoleAlive。
  await new Promise((resolve) => setTimeout(resolve, 20));
} catch (e) {
  console.error('导入 index.js 失败：', e);
  process.exit(1);
}
warnings.length = 0;
toasts.length = 0;

const CONSOLE_URL = 'http://127.0.0.1:47800';
const manualToast = '无法自动打开浏览器，请手动访问 ' + CONSOLE_URL;

async function runCase(name, fn) {
  test(name, async () => {
    try {
      warnings.length = 0;
      toasts.length = 0;
      opened.length = 0;
      await fn();
    } catch (e) {
      failed = true;
      throw e;
    }
  });
}

await runCase('openURL 缺失：提示手动访问并记录一次 warn', async () => {
  delete globalThis.host.openURL;
  setConsoleAlive(true);
  const result = await menuAction({ id: 'open-console' });
  assert.equal(result.toast, manualToast);
  assert.equal(toasts.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /宿主不支持 host\.openURL/);
  assert.match(warnings[0], new RegExp(CONSOLE_URL));
});

await runCase('openURL 抛异常：提示手动访问，warn 走脱敏截断', async () => {
  globalThis.host.openURL = () => { throw new Error('boom https://example.com/secret?token=1\n第二行'); };
  setConsoleAlive(true);
  const result = await menuAction({ id: 'open-console' });
  assert.equal(result.toast, manualToast);
  assert.equal(opened.length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /自动打开控制台失败：boom example\.com 第二行/);
  assert.doesNotMatch(warnings[0], /secret|token/);
});

await runCase('openURL 正常：打开正确地址并提示成功', async () => {
  globalThis.host.openURL = (url) => { opened.push(url); };
  setConsoleAlive(true);
  const result = await menuAction({ id: 'open-console' });
  assert.equal(result.toast, '已在浏览器打开控制台');
  assert.deepEqual(opened, [CONSOLE_URL]);
  assert.equal(warnings.length, 0);
});

await runCase('控制台未存活：不调用 openURL，提示控制台未启动', async () => {
  globalThis.host.openURL = () => { throw new Error('不应被调用'); };
  setConsoleAlive(false);
  const result = await menuAction({ id: 'open-console' });
  assert.match(result.toast, /控制台未启动/);
  assert.equal(warnings.length, 0);
  setConsoleAlive(true);
});

after(() => {
  console.warn = originalWarn;
  // 导入 index.js 可能留下定时器句柄，必须显式退出，避免测试挂住。
  setImmediate(() => process.exit(failed ? 1 : 0));
});
