// 飞书登录的集成测试：用真实的 Electron 会话和登录窗口，对着一台模拟的「需要飞书登录的画布」走通
// 登录 → 配对 → 执行器连接 → 领取任务 → 下载参考图 → 上传 → 回传，以及登录过期后的表现。
// 分两段运行：第一段登录后退出，第二段重新启动，确认登录状态被保留下来。
// 运行：npm run test:electron（需要本机 8080 端口空闲）
import {app, BrowserWindow, session} from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {startMockCanvas, APP, PNG} from './mock-canvas.mjs';
import {createFeishuLogin} from '../desktop/feishu-login.mjs';
import {CanvasAPI} from '../gateway/src/canvas-api.mjs';
import {pairCanvasDevice} from '../gateway/src/canvas-pairing.mjs';
import {downloadAll} from '../gateway/src/files.mjs';

const PARTITION = 'persist:test-feishu';
const TOKEN = 'dbwd_' + 't'.repeat(43);
const DEVICE = {deviceId: 'device-it', workerId: 'worker-it'};
const phase2 = process.argv.includes('--phase2');
const resultFile = process.env.QJIN_FEISHU_IT_RESULT;
// 测试用临时目录，不碰连接器和豆园自己的数据
const dataHome = process.env.QJIN_FEISHU_IT_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'qjin-feishu-it-'));
app.setPath('userData', dataHome);
app.on('window-all-closed', () => {});
// 入口文件不能在顶层 await app.whenReady()，否则应用永远不到就绪

const steps = [];
const logs = [], states = [];
async function step(name, run) {
  try { await run(); steps.push(`通过：${name}`); }
  catch (error) { steps.push(`失败：${name}（${error?.message || error}）`); throw error; }
}

function finish(ok, detail) {
  const report = {ok, steps, ...(detail ? {detail} : {})};
  if (resultFile) fs.writeFileSync(resultFile, JSON.stringify(report));
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + JSON.stringify(report));
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(async () => {
  let mock = null;
  if (!phase2) mock = await startMockCanvas();
  const base = `http://localhost:8080${APP}`;
  const feishu = createFeishuLogin({
    partition: PARTITION, base, device: DEVICE.deviceId,
    isOnline: url => url === base || url.startsWith(base + '/'), log: line => logs.push(line), onChange: state => states.push(state),
  });

  if (!phase2) {
    // 第一段：登录窗口里完成登录
    await step('未登录时判断为「未登录」', async () => {
      assert.equal(await feishu.ready(), false);
      assert.equal(feishu.view().status, 'logged-out');
    });
    await step('登录窗口打开后，登录完成即自动关闭并记为已登录', async () => {
      const pending = feishu.login({});
      let page = null;
      for (let i = 0; i < 60 && !page; i++) {
        page = BrowserWindow.getAllWindows().find(win => win.getTitle().includes('登录飞书') && !win.webContents.isLoading() && win.webContents.getURL().includes('/api/mock-login'));
        if (!page) await new Promise(resolve => setTimeout(resolve, 200));
      }
      assert.ok(page, '没有等到登录窗口加载出登录页');
      await page.webContents.executeJavaScript('document.getElementById("go").click()');
      assert.deepEqual(await pending, {ok: true});
      assert.equal(feishu.view().status, 'logged-in');
      assert.equal(feishu.view().userName, '测试用户');
      assert.ok(logs.some(line => line.includes('登录窗口打开：localhost')), JSON.stringify(logs));
      assert.ok(BrowserWindow.getAllWindows().every(win => !win.getTitle().includes('登录飞书')), '登录成功后窗口没有关闭');
    });
    // 把登录状态写到磁盘，再启动第二段
    await session.fromPartition(PARTITION).cookies.flushStore();
    const childResult = path.join(dataHome, 'phase2.json');
    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--phase2'], {
        env: {...process.env, QJIN_FEISHU_IT_DIR: dataHome, QJIN_FEISHU_IT_RESULT: childResult}, stdio: 'ignore',
      });
      child.once('error', reject);
      child.once('exit', value => resolve(value));
    });
    let report = null;
    try { report = JSON.parse(fs.readFileSync(childResult, 'utf8')); } catch {}
    steps.push(...(report?.steps || []));
    if (code !== 0 || !report?.ok) return finish(false, {childExit: code, error: report?.detail?.error});
    finish(true, {logs});
    return;
  }

  // 第二段：重新启动后
  await step('重新启动后登录状态仍在，不用再登录', async () => {
    await feishu.check();
    assert.equal(feishu.view().status, 'logged-in');
    assert.equal(feishu.view().userName, '测试用户');
    assert.equal(await feishu.ready(), true);
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qjin-feishu-data-'));
  await step('配对请求带上登录，配对成功并保存设备凭据', async () => {
    const raw = `qjin-canvas://pair/?base=${encodeURIComponent(base)}&code=${'a'.repeat(43)}`;
    const account = await pairCanvasDevice({raw, dataDir, identity: DEVICE, confirm: async () => true, fetchImpl: feishu.fetchFor(base)});
    assert.equal(account.userId, 'user-1');
    assert.equal(account.userName, '测试用户');
  });
  const api = new CanvasAPI({baseUrl: base, token: TOKEN, ...DEVICE, fetchImpl: feishu.fetchFor(base)});
  const control = async (name, value) => {
    const response = await fetch(`http://localhost:8080${APP}/api/test/${name}`, value === undefined ? {} : {method: 'POST', body: JSON.stringify(value)});
    return response.json();
  };
  await step('执行器连接、同步技能、设备心跳都通过登录和防跨站校验', async () => {
    await api.connect({deviceName: 'it', status: 'running', acceptingTasks: true, maxConcurrent: 1});
    assert.equal(api.capabilities.imageTaskV1, true);
    assert.equal(api.capabilities.claimReplayV1, true);
    assert.equal(await api.syncSkills([{externalId: 'a'}, {externalId: 'b'}]), 2);
    await api.deviceHeartbeat({status: 'running'});
    await api.heartbeat('task-it', undefined, {phase: '处理中', progress: 20});
  });
  let task;
  await step('领取到画布任务', async () => {
    await control('queue', {taskId: 'task-it', taskKind: 'image', taskType: 'freezone_image_gen', model: 'seedream-4.5', prompt: '测试', ratio: '1:1',
      referenceAssets: [{type: 'image', url: APP + '/api/v1/qjin/media/ref1'}]});
    task = await api.claim();
    assert.equal(task?.taskId, 'task-it');
    assert.equal(await api.claim(), null);
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qjin-feishu-files-'));
  let file = null;
  await step('参考图是画布内相对地址：补全地址并带登录下载，经过一次跳转拿到文件', async () => {
    file = {url: new URL(task.referenceAssets[0].url, base).href, type: 'image', name: '1-image'};
    await downloadAll([file], dir, () => {}, {fetchFor: feishu.fetchFor});
    assert.ok(file.path, '参考图没有下载下来：' + (file.error || '未知原因'));
    assert.deepEqual(fs.readFileSync(file.path).subarray(0, PNG.length), PNG);
  });
  await step('上传文件：带登录、防跨站校验，表单内容完整', async () => {
    const url = await api.upload('task-it', file.path, undefined, 'image');
    assert.equal(url, APP + '/api/v1/qjin/media/out1');
    const upload = (await control('state')).uploads[0];
    assert.match(upload.type, /^multipart\/form-data; boundary=/);
    assert.equal(upload.fields.taskId, 'task-it');
    assert.match(upload.fields.file, /^1-.*\.png$/);
    assert.ok(upload.bytes > PNG.length);
  });
  await step('回传任务结果', async () => {
    await api.result('task-it', {status: 'succeeded', imageUrl: APP + '/api/v1/qjin/media/out1'});
    const results = (await control('state')).results;
    assert.equal(results.length, 1);
    assert.equal(results[0].status, 'succeeded');
    assert.equal(results[0].deviceId, DEVICE.deviceId);
  });
  await step('登录过期：请求被画布跳到登录页，识别为需要重新登录', async () => {
    await session.fromPartition(PARTITION).cookies.remove(base, 'sid');
    await assert.rejects(api.claim(), error => error.code === 'CANVAS_REDIRECT' && error.status === 302);
    await feishu.check();
    assert.equal(feishu.view().status, 'logged-out');
    assert.equal(await feishu.ready(), false);
    const stuck = {url: base + '/api/v1/qjin/media/ref1', type: 'image', name: '1-image'};
    await downloadAll([stuck], dir, () => {}, {fetchFor: feishu.fetchFor});
    assert.match(stuck.error || '', /飞书登录可能已失效/);
    assert.equal(stuck.path, undefined);
    await assert.rejects(pairCanvasDevice({raw: `qjin-canvas://pair/?base=${encodeURIComponent(base)}&code=${'b'.repeat(43)}`, dataDir, identity: DEVICE, confirm: async () => true, fetchImpl: feishu.fetchFor(base)}),
      error => error.code === 'NETWORK');
  });
  await step('重新登录后恢复正常', async () => {
    const pending = feishu.login({});
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      page = BrowserWindow.getAllWindows().find(win => win.getTitle().includes('登录飞书') && !win.webContents.isLoading() && win.webContents.getURL().includes('/api/mock-login'));
      if (!page) await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(page, '没有等到登录窗口加载出登录页');
    await page.webContents.executeJavaScript('document.getElementById("go").click()');
    assert.deepEqual(await pending, {ok: true});
    assert.ok(states.includes('logged-out') && states.includes('logged-in'), JSON.stringify(states));
    await api.deviceHeartbeat({status: 'running'});
    assert.equal(await api.claim(), null);
  });
  await step('退出登录：登录状态清空', async () => {
    await feishu.logout();
    assert.equal(feishu.view().status, 'logged-out');
    assert.equal(await feishu.ready(), false);
  });
  finish(true, {logs});
}).catch(error => {
  finish(false, {error: String(error?.stack || error), logs});
});
