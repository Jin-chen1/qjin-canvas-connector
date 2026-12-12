// 飞书登录核心逻辑的单元测试（不依赖 Electron）。运行：node --test test/feishu-session.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLoginSession} from '../desktop/feishu-session.mjs';

const ORIGIN = 'https://canvas.example/app/app_x';
const PROBE = ORIGIN + '/api/canvas/doubao/security/check';
const ME = ORIGIN + '/api/v1/auth/me';
const API = ORIGIN + '/api/canvas/doubao/tasks/claim';
const redirectError = () => Object.assign(new Error('Redirect was cancelled'), {name: 'Error'});

function harness(handler) {
  const jar = new Map(), pages = [], polls = [], sent = [], logs = [];
  let clock = 1_000_000;
  const core = createLoginSession({
    base: ORIGIN, device: 'device-unit',
    isOnline: url => url.startsWith(ORIGIN + '/'),
    transport: async (url, init) => { sent.push({url, init}); return handler(url, init); },
    cookies: {
      get: async (_url, name) => jar.has(name) ? [{value: jar.get(name)}] : [],
      set: async ({name, value}) => { jar.set(name, value); },
    },
    clearCookies: async () => { jar.clear(); },
    openWindow: info => {
      const page = {info, closed: null, close: null, focus: null};
      page.closed = new Promise(resolve => { page.close = resolve; });
      page.focus = () => { page.focused = true; };
      pages.push(page);
      return page;
    },
    every: (fn, ms) => { polls.push({fn, ms}); return () => {}; },
    log: line => logs.push(line),
    now: () => clock,
    recheckMs: 1000,
  });
  return {core, jar, pages, polls, sent, logs, advance: ms => { clock += ms; }};
}
const json = value => new Response(JSON.stringify(value), {status: 200, headers: {'Content-Type': 'application/json'}});
// 已登录时，禁用名单查询接口和页面接口 auth/me 各自的返回
const okCheck = () => json({success: true, banned: false});
const me = () => json({ok: true, data: {username: 'zhangsan'}});
// 所有请求都按已登录响应
const loggedIn = url => (url === ME ? me() : okCheck());
// 模拟 Electron 会话遇到跳转时的表现：直接报错
const wall = () => { throw redirectError(); };
const post = (extra = {}) => ({method: 'POST', redirect: 'manual', body: '{}', ...extra});

test('未登录：探测被跳转，状态是「未登录」，ready 返回 false', async () => {
  const {core} = harness(wall);
  assert.equal(core.view().status, 'unknown');
  assert.equal(await core.ready(), false);
  assert.deepEqual(core.view(), {status: 'logged-out', userName: '', error: ''});
});

test('已登录：禁用名单查询返回成功，状态记为已登录并取到用户名', async () => {
  const {core, sent} = harness(loggedIn);
  assert.equal(await core.ready(), true);
  assert.deepEqual(core.view(), {status: 'logged-in', userName: 'zhangsan', error: ''});
  const [probe, user] = sent;
  assert.equal(probe.url, PROBE);
  assert.equal(probe.init.method, 'POST');
  assert.equal(probe.init.redirect, 'manual');
  assert.equal(probe.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(probe.init.body), {deviceId: 'device-unit'});
  assert.equal(user.url, ME);
});

test('返回 200 但不是成功结果时不下结论，同一种情况只记一次日志', async () => {
  let respond = okCheck;
  const {core, logs} = harness(url => (url === ME ? me() : respond()));
  await core.check();
  respond = () => new Response('<!doctype html><title>登录</title>', {status: 200, headers: {'Content-Type': 'text/html'}});
  await core.check();
  await core.check();
  assert.equal(core.view().status, 'logged-in');
  assert.match(core.view().error, /^HTTP 200 text\/html/);
  assert.equal(logs.filter(line => line.includes('判断不出来')).length, 1);
  respond = () => json({success: false, error: 'SERVER_ERROR'});
  await core.check();
  assert.equal(core.view().status, 'logged-in');
  assert.match(core.view().error, /SERVER_ERROR/);
  assert.equal(logs.filter(line => line.includes('判断不出来')).length, 2);
  respond = okCheck;
  await core.check();
  assert.equal(core.view().error, '');
});

test('已登录但用户名取不到时，登录状态不受影响', async () => {
  const {core} = harness(url => (url === ME ? wall() : okCheck()));
  assert.equal(await core.ready(), true);
  assert.deepEqual(core.view(), {status: 'logged-in', userName: '', error: ''});
});

test('画布自己出错时不下结论，保留上次的判断', async () => {
  let respond = loggedIn;
  const {core} = harness(() => respond());
  await core.check();
  respond = () => new Response('bad gateway', {status: 502});
  await core.check();
  assert.equal(core.view().status, 'logged-in');
  assert.equal(core.view().error, 'HTTP 502');
});

test('探测请求没有完成时保留上次的判断', async () => {
  let respond = loggedIn;
  const {core} = harness(() => respond());
  await core.check();
  respond = () => { throw new TypeError('fetch failed'); };
  await core.check();
  assert.equal(core.view().status, 'logged-in');
  assert.match(core.view().error, /fetch failed/);
});

test('会话请求遇到跳转：manual 时得到 302 响应，error 时报错', async () => {
  const {core} = harness(wall);
  const fetchImpl = core.fetchFor(API);
  const response = await fetchImpl(API, post());
  assert.equal(response.status, 302);
  await assert.rejects(fetchImpl(API, post({redirect: 'error'})), TypeError);
});

test('带登录的请求：会话 cookie 由会话自动带上，防跨站凭据写进会话并与请求头同值', async () => {
  const {core, jar, sent} = harness(loggedIn);
  await core.fetchFor(API)(API, post({
    headers: {'Content-Type': 'application/json', 'X-Suda-Csrf-Token': 'csrf-a', Cookie: 'suda-csrf-token=csrf-a'},
    credentials: 'omit',
  }));
  const {init} = sent.at(-1);
  assert.equal(init.credentials, 'include');
  assert.equal(init.headers.has('cookie'), false);
  assert.equal(init.headers.get('x-suda-csrf-token'), 'csrf-a');
  assert.equal(jar.get('suda-csrf-token'), 'csrf-a');
});

test('会话里已有画布页面留下的防跨站凭据时，请求头沿用同一个值', async () => {
  const {core, jar, sent} = harness(loggedIn);
  jar.set('suda-csrf-token', 'from-page');
  await core.fetchFor(API)(API, post({headers: {'X-Suda-Csrf-Token': 'csrf-a'}}));
  assert.equal(sent.at(-1).init.headers.get('x-suda-csrf-token'), 'from-page');
  assert.equal(jar.get('suda-csrf-token'), 'from-page');
});

test('登录状态只用于线上画布的请求', async () => {
  const {core} = harness(loggedIn);
  assert.equal(core.fetchFor('http://localhost:8080/app/app_x'), undefined);
  await assert.rejects(core.fetchFor(API)('https://other.example/app/app_x/api/v1/auth/me', post()), /只用于线上画布/);
});

test('已登录时 login 不再打开窗口', async () => {
  const {core, pages} = harness(loggedIn);
  assert.deepEqual(await core.login(), {ok: true});
  assert.equal(pages.length, 0);
});

// login 先探测一次再决定是否打开窗口，这里等它走到打开窗口那一步
const settle = () => new Promise(resolve => setImmediate(resolve));

test('login 打开登录窗口，探测到登录后关闭窗口', async () => {
  let respond = wall;
  const {core, pages, polls} = harness(() => respond());
  const done = core.login({parent: {}});
  await settle();
  assert.equal(pages.length, 1);
  assert.equal(pages[0].info.url, ORIGIN);
  respond = loggedIn;
  polls.find(item => item.ms === 1000).fn();
  assert.deepEqual(await done, {ok: true});
  assert.equal(core.view().status, 'logged-in');
});

test('登录窗口没登录就关闭时，login 返回未登录', async () => {
  const {core, pages} = harness(wall);
  const done = core.login();
  await settle();
  pages[0].close();
  assert.deepEqual(await done, {ok: false});
  assert.equal(core.view().status, 'logged-out');
});

test('登录窗口打开期间再次 login，复用同一个窗口', async () => {
  const {core, pages} = harness(wall);
  const first = core.login();
  await settle();
  const second = core.login();
  assert.equal(pages[0].focused, true);
  pages[0].close();
  assert.equal(await first, await second);
  assert.equal(pages.length, 1);
});

test('logout 清空登录状态', async () => {
  const {core, jar} = harness(loggedIn);
  await core.check();
  jar.set('sid', 'x');
  await core.logout();
  assert.equal(jar.size, 0);
  assert.equal(core.view().status, 'logged-out');
  assert.equal(await core.ready(), false);
});

test('下载素材拿到网页时按登录问题处理', async () => {
  let probeRespond = loggedIn;
  const htmlPage = () => new Response('<!doctype html><title>登录</title>', {status: 200, headers: {'Content-Type': 'text/html; charset=utf-8'}});
  const {core} = harness(url => (url === PROBE ? probeRespond() : htmlPage()));
  await core.check();
  await assert.rejects(core.fetchFor(API)(API, {method: 'GET'}), /飞书登录可能已失效/);
  await core.check();
  assert.equal(core.view().status, 'logged-in');
  // 素材被带到了登录页：探测发现登录确实已经失效
  probeRespond = wall;
  await assert.rejects(core.fetchFor(API)(API, {method: 'GET'}), /飞书登录可能已失效/);
  await core.check();
  assert.equal(core.view().status, 'logged-out');
});

test('已登录超过复查间隔后，view 会重新探测并发现登录过期', async () => {
  let respond = loggedIn;
  const {core, advance} = harness(() => respond());
  await core.check();
  advance(999);
  core.view();
  assert.equal(core.view().status, 'logged-in');
  respond = wall;
  advance(2);
  core.view();
  await core.check();
  assert.equal(core.view().status, 'logged-out');
});
