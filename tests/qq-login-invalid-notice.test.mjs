// QQ 音乐登录失效：后台上报/静默请求立即标记账号失效并前台提示一次。
// 运行：node --test tests/qq-login-invalid-notice.test.mjs
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as accounts from '../shared/accounts.js';
import { switchAccount, accounts_ as publicAccounts, verifyAccounts, account } from '../providers/qq/login.js';
import { nowPlaying, playEnded, home } from '../providers/qq/api.js';
import * as model from '../providers/qq/models.js';

const storage = new Map();
const files = new Map();
const toasts = [];
const calls = [];
let handler = async () => ({ code: 0, req_0: { code: 0, data: {} } });

globalThis.host = {
  __console: true,
  dir: '/tmp/fake-plugin',
  platform: process.platform,
  t: (message) => String(message),
  setting: () => '',
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    remove: (key) => storage.delete(key),
  },
  files: {
    readText: (name) => files.get(name) ?? '',
    write: (name, text) => files.set(name, text),
  },
  cache: { invalidate: () => {} },
  crypto: { md5: (text) => 'md5:' + String(text).length },
  ui: { toast: (text) => toasts.push(String(text)) },
  openURL: () => {},
  spawn: () => ({ pid: 1, kill() {} }),
};

globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  let call;
  if (u.includes('/cgi-bin/musicu.fcg')) {
    const body = JSON.parse(options.body || '{}');
    call = { channel: 'write', url: u, module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param };
  } else if (u.includes('/cgi-bin/musics.fcg')) {
    const body = JSON.parse(options.body || '{}');
    call = { channel: 'cgi', url: u, module: body.req_0?.module, method: body.req_0?.method, param: body.req_0?.param };
  } else {
    call = { channel: 'web', url: u };
  }
  calls.push(call);
  const body = await handler(call);
  return { ok: true, status: 200, json: async () => body };
};

const cgiOk = (data) => ({ code: 0, req_0: { code: 0, data } });
const signInExpired = () => ({ code: 301, req_0: { code: 301 } });
const profileOk = () => cgiOk({ info: { nick: '测试用户', logo: 'https://q.example/a.jpg' } });
const playableDetail = (mid, id) => cgiOk({
  track_info: {
    id, mid, name: '曲目', interval: 200,
    singer: [{ mid: 's1', name: '歌手' }],
    album: { mid: 'a1', name: '专辑' },
    file: { media_mid: mid },
  },
});

const seedAccount = (userId) => accounts.upsert('qq', {
  id: String(userId), name: 'u' + userId, imageUrl: '',
  credential: { uin: String(userId), musickey: 'key-' + userId, loginType: 6 },
});
const reset = (userId = '100') => {
  storage.clear();
  files.clear();
  toasts.length = 0;
  calls.length = 0;
  model.songCache.clear();
  accounts.clear('qq');
  seedAccount('100');
  seedAccount('200');
  switchAccount(userId);
  calls.length = 0;
  toasts.length = 0;
};
const savedAccount = (id = '100') => accounts.list('qq').find((a) => a.id === id);
const persistedAccount = (id = '100') => {
  const json = JSON.parse(files.get('credentials.json') || '{}');
  return (json['p:core:accounts:qq'] || []).find((a) => a.id === id);
};

let failed = false;
async function runCase(name, fn) {
  test(name, async () => {
    try { await fn(); } catch (e) { failed = true; throw e; }
  });
}

await runCase('nowPlaying：songDetail 抛 signIn 仍 resolve，标记当前账号失效并只提示一次', async () => {
  reset();
  handler = async (call) => (call.method === 'get_song_detail_yqq' ? signInExpired() : profileOk());
  await nowPlaying({ track: { id: 'midA' } });
  assert.equal(savedAccount().invalid, true);
  assert.ok(savedAccount().invalidAt > 0);
  assert.equal(persistedAccount().invalid, true, 'invalid 必须持久化到账号表');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /登录已失效|登录失效/);
  assert.match(toasts[0], /重新登录/);
  assert.equal(publicAccounts().find((a) => a.id === '100').invalid, true, '账号页无需手动检查即可看到失效');

  const before = calls.length;
  await nowPlaying({ track: { id: 'midB' } });
  await nowPlaying({ track: { id: 'midC' } });
  assert.equal(toasts.length, 1, '同一账号同一次失效不重复提示');
  assert.equal(calls.length, before, '账号已失效后后台播放上报直接跳过请求');
});

await runCase('playEnded：上报写入 cgi 抛 signIn 仍 resolve 并标记失效', async () => {
  reset();
  const mid = 'midPlayEnd';
  handler = async (call) => {
    if (call.method === 'get_song_detail_yqq') return playableDetail(mid, 123456);
    if (call.method === 'ReportPlayRecentlyInfo') return signInExpired();
    return profileOk();
  };
  await playEnded({ track: { id: mid } });
  assert.equal(savedAccount().invalid, true);
  assert.equal(persistedAccount().invalid, true);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /登录已失效/);
});

await runCase('非 signIn 错误（unavailable / 业务失败）不标失效、不提示，日志保留', async () => {
  reset();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    handler = async () => cgiOk({}); // 缺 track_info → fail('unavailable')
    await nowPlaying({ track: { id: 'midUnavailable' } });
    assert.notEqual(savedAccount().invalid, true);
    assert.equal(toasts.length, 0);

    handler = async () => ({ code: 500003, req_0: { code: 500003 } }); // 普通业务拒绝
    await nowPlaying({ track: { id: 'midBusiness' } });
    assert.notEqual(savedAccount().invalid, true);
    assert.equal(toasts.length, 0);
    assert.ok(warnings.some((line) => line.includes('播放上报')), '原有失败日志仍应保留');
  } finally {
    console.warn = originalWarn;
  }
});

await runCase('account() 恢复有效凭据后清除 invalid，再次失效可再次提示', async () => {
  reset();
  handler = async (call) => (call.method === 'get_song_detail_yqq' ? signInExpired() : profileOk());
  await nowPlaying({ track: { id: 'midFirst' } });
  assert.equal(savedAccount().invalid, true);
  assert.equal(toasts.length, 1);

  handler = async () => profileOk();
  const user = await account();
  assert.ok(user, '恢复后 account() 应返回账号信息');
  assert.equal(savedAccount().invalid, false);
  assert.equal(savedAccount().invalidAt, 0);
  assert.equal(publicAccounts().find((a) => a.id === '100').invalid, false);

  handler = async (call) => (call.method === 'get_song_detail_yqq' ? signInExpired() : profileOk());
  await nowPlaying({ track: { id: 'midSecond' } });
  assert.equal(savedAccount().invalid, true);
  assert.equal(toasts.length, 2, '恢复后再次失效应重新提示');
});

await runCase('quiet() 吞掉的 signIn 同样标记失效并只提示一次', async () => {
  reset();
  handler = async (call) => {
    if (call.method === 'get_new_song_info') {
      return cgiOk({ songlist: [{ id: 9001, mid: 'fresh1', name: '新歌', interval: 100, singer: [], album: {} }] });
    }
    return call.channel === 'cgi' ? signInExpired() : { code: 0 };
  };
  const result = await home();
  assert.ok(result && Array.isArray(result.sections), 'home() 不应因后台静默失败抛出');
  assert.equal(savedAccount().invalid, true);
  assert.equal(persistedAccount().invalid, true);
  assert.equal(toasts.length, 1);
});

await runCase('verifyAccounts 回归：逐账号校验并只标记失效账号', async () => {
  reset();
  handler = async () => profileOk();
  // 100 有效，200 失效：android 通道的 GetLoginUserInfo 请求体 comm.authst 是账号凭据。
  const baseFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes('/cgi-bin/musics.fcg')) {
      const body = JSON.parse(options.body || '{}');
      if (body?.comm?.authst === 'key-200') {
        calls.push({ channel: 'cgi' });
        return { ok: true, status: 200, json: async () => signInExpired() };
      }
    }
    return baseFetch(url, options);
  };
  try {
    const list = await verifyAccounts();
    assert.equal(list.find((a) => a.id === '100').invalid, false);
    assert.equal(list.find((a) => a.id === '200').invalid, true);
    assert.equal(savedAccount('200').invalid, true);
    assert.equal(savedAccount('100').invalid, false);
  } finally {
    globalThis.fetch = baseFetch;
  }
});

after(() => {
  setImmediate(() => process.exit(failed ? 1 : 0));
});
